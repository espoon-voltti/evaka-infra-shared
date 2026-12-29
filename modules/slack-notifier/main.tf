data "aws_partition" "current" {}

locals {
  function_name      = "${var.name_prefix}-slack-notifier"
  rule_name          = "${var.name_prefix}-slack-notifier-log-error-check"
  reminder_rule_name = "${var.name_prefix}-slack-notifier-alarm-reminder"

  # Without a topic no alarm routes to Slack, so there is nothing to remind about.
  alarm_reminder_enabled = var.alarm_reminder_enabled && var.alarm_sns_topic_arn != null

  # No log groups to scan means the scheduled scan has nothing to do: skip the
  # schedule and the Insights grants, leaving an alarm-forwarder-only deployment.
  log_scan_enabled = length(var.log_group_names) > 0 || length(var.log_sources) > 0

  log_source_prefixes    = distinct(flatten([for s in var.log_sources : s.log_group_name_prefixes]))
  log_source_exact_names = distinct(flatten([for s in var.log_sources : s.log_group_names]))

  # From 2027-04-26 CloudWatch Logs authorizes log-group actions (CreateLogGroup,
  # StartQuery) only against the log group's own ARN, while `<log group ARN>:*`
  # covers its log streams, so every log grant below matches both.
  log_group_arn_prefix = "arn:${data.aws_partition.current.partition}:logs:*:${var.account_id}:log-group:"
  lambda_log_group_arn = "${local.log_group_arn_prefix}/aws/lambda/${local.function_name}"

  base_iam_statements = [
    {
      Effect   = "Allow"
      Action   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = [local.lambda_log_group_arn, "${local.lambda_log_group_arn}:*"]
    },
    {
      Effect   = "Allow"
      Action   = ["ssm:GetParameter"]
      Resource = "arn:${data.aws_partition.current.partition}:ssm:*:${var.account_id}:parameter${var.slack_webhook_ssm_name}"
    },
  ]

  # concat() of two separately gated single-statement lists, not one conditional
  # returning both: the two statements have different object types (Resource is a
  # list in one and a string in the other), so Terraform cannot unify them into a
  # list and compares them as a 2-tuple against the empty one, which fails with
  # "Inconsistent conditional result types".
  log_scan_iam_statements = concat(
    length(var.log_group_names) > 0 ? [{
      Effect   = "Allow"
      Action   = ["logs:StartQuery"]
      Resource = flatten([for n in var.log_group_names : ["${local.log_group_arn_prefix}${n}", "${local.log_group_arn_prefix}${n}:*"]])
    }] : [],
    length(local.log_source_exact_names) > 0 || length(local.log_source_prefixes) > 0 ? [{
      Effect = "Allow"
      Action = ["logs:StartQuery"]
      Resource = concat(
        flatten([for n in local.log_source_exact_names : ["${local.log_group_arn_prefix}${n}", "${local.log_group_arn_prefix}${n}:*"]]),
        [for p in local.log_source_prefixes : "${local.log_group_arn_prefix}${p}*"],
      )
    }] : [],
    # DescribeLogGroups cannot be scoped to log groups by name: being a list
    # operation it authorizes against an ARN with an empty log-group name
    # (`log-group::log-stream:`, per an ESC AccessDenied), which no prefixed
    # resource matches. Only this metadata listing is account-wide — reading log
    # content still requires the prefix-scoped StartQuery grant above, and the
    # lambda asks for one prefix at a time regardless.
    length(local.log_source_prefixes) > 0 ? [{
      Effect   = "Allow"
      Action   = ["logs:DescribeLogGroups"]
      Resource = "arn:${data.aws_partition.current.partition}:logs:*:${var.account_id}:log-group:*"
    }] : [],
    local.log_scan_enabled ? [{
      Effect   = "Allow"
      Action   = ["logs:GetQueryResults"]
      Resource = "*"
    }] : [],
  )

  # Granted whenever there is a topic, not only with the schedule on, so a manual
  # alarm-reminder invocation works in an account that has the schedule off.
  alarm_reminder_iam_statements = var.alarm_sns_topic_arn != null ? [
    {
      Effect   = "Allow"
      Action   = ["cloudwatch:DescribeAlarms"]
      Resource = "arn:${data.aws_partition.current.partition}:cloudwatch:*:${var.account_id}:alarm:*"
    }
  ] : []

  kms_iam_statements = var.slack_webhook_kms_arn != "" ? [
    {
      Effect   = "Allow"
      Action   = ["kms:Decrypt"]
      Resource = var.slack_webhook_kms_arn
    }
  ] : []

  # Self-gating: enabled by default, but skipped without an SNS topic so a
  # default-on alarm never breaks a log-scan-only (topic-less) consumer.
  backup_failed_alarm_enabled = var.backup_failed_alarm_enabled && var.alarm_sns_topic_arn != null

  # Aborted jobs are left out: AWS Backup only aborts a job a user cancelled.
  backup_failure_metrics = {
    backup_failed  = "NumberOfBackupJobsFailed"
    backup_expired = "NumberOfBackupJobsExpired"
    copy_failed    = "NumberOfCopyJobsFailed"
  }

  # The lambda finds a delivered batch's settings by the filter name the batch
  # carries, so these keys must be the subscription filters' names.
  log_subscriptions = {
    for key, subscription in var.log_subscriptions : "${local.function_name}-${key}" => {
      log_group_name = subscription.log_group_name
      filter_pattern = subscription.filter_pattern
      format         = subscription.format
      account_names  = subscription.account_names
      channel        = subscription.channel
      rules          = subscription.rules
    }
  }
}

# The lambda is split into an entry point, shared lib, and one file per check /
# message handler, so zip the whole dir. Tests, stubs and the build artifact
# itself are excluded; the zip is written outside the source dir to avoid
# packaging its own output.
data "archive_file" "slack_notifier" {
  type        = "zip"
  source_dir  = "${path.module}/lambda"
  output_path = "${path.module}/slack_notifier.zip"
  # Fixed mode so the zip hash is identical on Windows and Unix
  output_file_mode = "0644"
  excludes = [
    "slack_notifier.test.mjs",
    "stub-ssm.mjs",
    "stub-cloudwatch-logs.mjs",
    "stub-cloudwatch.mjs",
    "mock-aws-loader.mjs",
    "slack_notifier.zip"
  ]
}

resource "aws_iam_role" "slack_notifier" {
  name                 = "${var.name_prefix}-slack-notifier"
  path                 = var.iam_role_path
  permissions_boundary = var.permissions_boundary

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action = "sts:AssumeRole"
        Effect = "Allow"
        Principal = {
          Service = "lambda.amazonaws.com"
        }
      }
    ]
  })
}

resource "aws_iam_role_policy" "slack_notifier" {
  name_prefix = "${var.name_prefix}-slack-notifier-"
  role        = aws_iam_role.slack_notifier.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      local.base_iam_statements,
      local.log_scan_iam_statements,
      local.alarm_reminder_iam_statements,
      local.kms_iam_statements,
    )
  })
}

#tfsec:ignore:aws-lambda-enable-tracing
resource "aws_lambda_function" "slack_notifier" {
  function_name    = local.function_name
  description      = "Forwards CloudWatch alarms, log errors and log events to Slack"
  role             = aws_iam_role.slack_notifier.arn
  handler          = "slack_notifier.handler"
  runtime          = "nodejs24.x"
  timeout          = 60 # Must exceed QUERY_DEADLINE_MS in lambda/lib.mjs.
  filename         = data.archive_file.slack_notifier.output_path
  source_code_hash = data.archive_file.slack_notifier.output_base64sha256

  environment {
    variables = {
      SLACK_WEBHOOK_SSM_NAME = var.slack_webhook_ssm_name
      SLACK_CHANNEL          = var.slack_channel != null ? var.slack_channel : ""
      SLACK_USERNAME         = var.slack_username != null ? var.slack_username : ""
      LOG_GROUP_NAMES        = join(",", var.log_group_names)
      LOG_QUERY_SECONDS      = tostring(var.log_query_seconds)
      LOG_SOURCES_JSON       = jsonencode(var.log_sources)
      LOG_SUBSCRIPTIONS_JSON = jsonencode({ for name, s in local.log_subscriptions : name => { format = s.format, account_names = s.account_names, channel = s.channel, rules = s.rules } })
      ALARM_SNS_TOPIC_ARN    = var.alarm_sns_topic_arn != null ? var.alarm_sns_topic_arn : ""
    }
  }
}

# SNS subscription: alarm state changes -> Lambda
resource "aws_sns_topic_subscription" "slack_notifier" {
  count     = var.alarm_sns_topic_arn != null ? 1 : 0
  topic_arn = var.alarm_sns_topic_arn
  protocol  = "lambda"
  endpoint  = aws_lambda_function.slack_notifier.arn
}

resource "aws_lambda_permission" "sns_invoke" {
  count         = var.alarm_sns_topic_arn != null ? 1 : 0
  statement_id  = "AllowSNSInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.slack_notifier.function_name
  principal     = "sns.amazonaws.com"
  source_arn    = var.alarm_sns_topic_arn
}

# Log subscriptions: log group -> lambda, per event batch.
resource "aws_lambda_permission" "log_subscription" {
  for_each = local.log_subscriptions

  statement_id  = "AllowLogsInvoke-${each.key}"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.slack_notifier.function_name
  principal     = "logs.amazonaws.com"
  # Partition and region must come from the function's ARN, which stays known
  # while the function is updated in place. A data source goes unknown whenever
  # a caller's depends_on defers this module's reads, and the replacement that
  # forces leaves log deliveries unauthorized until it completes.
  source_arn = format(
    "arn:%s:logs:%s:%s:log-group:%s:*",
    split(":", aws_lambda_function.slack_notifier.arn)[1],
    split(":", aws_lambda_function.slack_notifier.arn)[3],
    var.account_id,
    each.value.log_group_name,
  )
}

resource "aws_cloudwatch_log_subscription_filter" "log_subscription" {
  for_each = local.log_subscriptions

  name            = each.key
  log_group_name  = each.value.log_group_name
  filter_pattern  = each.value.filter_pattern
  destination_arn = aws_lambda_function.slack_notifier.arn

  depends_on = [aws_lambda_permission.log_subscription]
}

# Metric alarms -> SNS topic -> lambda -> Slack.
# The lambda's buildAlarmPayload formats any standard CloudWatch alarm message,
# so no lambda change is needed to support these.
resource "aws_cloudwatch_metric_alarm" "metric_alarm" {
  for_each = var.metric_alarms

  alarm_name          = "${var.name_prefix}-${each.key}"
  namespace           = each.value.namespace
  metric_name         = each.value.metric_name
  comparison_operator = each.value.comparison_operator
  threshold           = each.value.threshold
  statistic           = each.value.statistic
  period              = each.value.period
  evaluation_periods  = each.value.evaluation_periods
  datapoints_to_alarm = each.value.datapoints_to_alarm
  treat_missing_data  = each.value.treat_missing_data
  dimensions          = each.value.dimensions
  alarm_description   = each.value.alarm_description

  alarm_actions = [var.alarm_sns_topic_arn]
  ok_actions    = each.value.notify_on_ok ? [var.alarm_sns_topic_arn] : []

  lifecycle {
    precondition {
      condition     = var.alarm_sns_topic_arn != null
      error_message = "slack-notifier metric alarms require alarm_sns_topic_arn to be set so alarms can route to the lambda."
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "backup_failed" {
  count = local.backup_failed_alarm_enabled ? 1 : 0

  alarm_name          = "${var.name_prefix}-backup-failed"
  alarm_description   = "Backup or copy job did not complete in ${var.name_prefix}"
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  # Without FILL the sum has no datapoint for an hour in which any one of these
  # metrics was not published, which hides the failures the others report.
  metric_query {
    id          = "failures"
    expression  = join(" + ", [for id in keys(local.backup_failure_metrics) : "FILL(${id}, 0)"])
    label       = "Failed or expired backup jobs and failed copy jobs"
    return_data = true
  }

  dynamic "metric_query" {
    for_each = local.backup_failure_metrics
    content {
      id = metric_query.key
      metric {
        namespace   = "AWS/Backup"
        metric_name = metric_query.value
        dimensions  = var.backup_failed_alarm_dimensions
        period      = 3600
        stat        = "Sum"
      }
    }
  }

  alarm_actions = [var.alarm_sns_topic_arn]

  lifecycle {
    precondition {
      condition     = !contains(keys(var.metric_alarms), "backup-failed")
      error_message = "metric_alarms has a backup-failed entry, which would share this built-in alarm's name. Set backup_failed_alarm_enabled = false to use your own."
    }
  }
}

moved {
  from = aws_cloudwatch_metric_alarm.metric_alarm["backup-failed"]
  to   = aws_cloudwatch_metric_alarm.backup_failed[0]
}

# EventBridge schedule: check logs every 5 minutes, at minutes 2, 7, ... 57. No
# run starts in an hour's first two minutes, when Logs Insights sometimes keeps a
# query Scheduled for longer than the lambda polls it.
resource "aws_cloudwatch_event_rule" "log_error_check" {
  count = local.log_scan_enabled ? 1 : 0

  name                = local.rule_name
  description         = "Check for service errors in logs every 5 minutes"
  schedule_expression = "cron(2/5 * * * ? *)"
}

resource "aws_cloudwatch_event_target" "log_error_check" {
  count = local.log_scan_enabled ? 1 : 0

  rule = aws_cloudwatch_event_rule.log_error_check[0].name
  arn  = aws_lambda_function.slack_notifier.arn
}

resource "aws_lambda_permission" "eventbridge_invoke" {
  count = local.log_scan_enabled ? 1 : 0

  statement_id  = "AllowEventBridgeInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.slack_notifier.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.log_error_check[0].arn
}

# EventBridge schedule: once a day, list the alarms still in ALARM state. The
# constant input is the same event a manual `aws lambda invoke` sends to run the
# reminder on demand.
resource "aws_cloudwatch_event_rule" "alarm_reminder" {
  count = local.alarm_reminder_enabled ? 1 : 0

  name                = local.reminder_rule_name
  description         = "Remind Slack of alarms still in ALARM state"
  schedule_expression = var.alarm_reminder_schedule_expression
}

resource "aws_cloudwatch_event_target" "alarm_reminder" {
  count = local.alarm_reminder_enabled ? 1 : 0

  rule  = aws_cloudwatch_event_rule.alarm_reminder[0].name
  arn   = aws_lambda_function.slack_notifier.arn
  input = jsonencode({ action = "alarm-reminder" })
}

resource "aws_lambda_permission" "eventbridge_invoke_alarm_reminder" {
  count = local.alarm_reminder_enabled ? 1 : 0

  statement_id  = "AllowEventBridgeInvokeAlarmReminder"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.slack_notifier.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.alarm_reminder[0].arn
}

# Event alerts: an EventBridge rule per alert -> lambda -> Slack. The input
# template sends the alert's settings with the event, which keeps them out of
# the lambda's environment and its 4 KB limit.
resource "aws_cloudwatch_event_rule" "event_alert" {
  for_each = var.event_alerts

  name          = "${local.function_name}-${each.key}"
  description   = each.value.title
  event_pattern = each.value.event_pattern
}

resource "aws_cloudwatch_event_target" "event_alert" {
  for_each = var.event_alerts

  rule = aws_cloudwatch_event_rule.event_alert[each.key].name
  arn  = aws_lambda_function.slack_notifier.arn

  input_transformer {
    # EventBridge accepts <aws.events.event.json> only as a bare JSON value,
    # which jsonencode would quote, so it goes in after encoding.
    input_template = replace(
      jsonencode({
        eventAlert = {
          title        = each.value.title
          namePrefix   = var.name_prefix
          runbook      = each.value.runbook
          fields       = each.value.fields
          resourcePath = each.value.resource_path
          channel      = each.value.channel
        }
        event = "EVENT_JSON_PLACEHOLDER"
      }),
      "\"EVENT_JSON_PLACEHOLDER\"",
      "<aws.events.event.json>",
    )
  }
}

resource "aws_lambda_permission" "event_alert" {
  for_each = var.event_alerts

  statement_id  = "AllowEventAlert-${each.key}"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.slack_notifier.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.event_alert[each.key].arn
}
