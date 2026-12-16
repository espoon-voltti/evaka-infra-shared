data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

locals {
  function_name = "${var.name_prefix}-github-workflow-dispatch"
  arn_prefix    = "arn:${data.aws_partition.current.partition}"
  account_id    = data.aws_caller_identity.current.account_id

  lambda_log_group_arn = "${local.arn_prefix}:logs:*:${local.account_id}:log-group:/aws/lambda/${local.function_name}"

  kms_iam_statements = var.credential_kms_arn != null ? [
    {
      Effect   = "Allow"
      Action   = ["kms:Decrypt"]
      Resource = var.credential_kms_arn
    }
  ] : []
}

data "archive_file" "dispatch" {
  type        = "zip"
  source_file = "${path.module}/lambda/dispatch.mjs"
  output_path = "${path.module}/github_workflow_dispatch.zip"
  # Fixed mode so the zip hash is identical on Windows and Unix
  output_file_mode = "0644"
}

resource "aws_iam_role" "dispatch" {
  name = local.function_name

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action    = "sts:AssumeRole"
        Effect    = "Allow"
        Principal = { Service = "lambda.amazonaws.com" }
      }
    ]
  })
}

resource "aws_iam_role_policy" "dispatch" {
  name_prefix = "${local.function_name}-"
  role        = aws_iam_role.dispatch.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [
        {
          Effect   = "Allow"
          Action   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
          Resource = [local.lambda_log_group_arn, "${local.lambda_log_group_arn}:*"]
        },
        {
          Effect   = "Allow"
          Action   = ["ssm:GetParameter"]
          Resource = "${local.arn_prefix}:ssm:*:${local.account_id}:parameter${var.credential_ssm_name}"
        },
      ],
      local.kms_iam_statements,
    )
  })
}

#tfsec:ignore:aws-lambda-enable-tracing
resource "aws_lambda_function" "dispatch" {
  function_name    = local.function_name
  description      = "Dispatches the ${var.workflow} workflow of ${var.repository}"
  role             = aws_iam_role.dispatch.arn
  handler          = "dispatch.handler"
  runtime          = "nodejs24.x"
  architectures    = ["arm64"]
  timeout          = 30
  filename         = data.archive_file.dispatch.output_path
  source_code_hash = data.archive_file.dispatch.output_base64sha256

  environment {
    variables = {
      REPOSITORY           = var.repository
      WORKFLOW             = var.workflow
      REF                  = var.ref
      INPUTS_JSON          = jsonencode(var.inputs)
      CREDENTIAL_SSM_NAME  = var.credential_ssm_name
      GITHUB_APP_CLIENT_ID = var.github_app_client_id != null ? var.github_app_client_id : ""
    }
  }
}

resource "aws_iam_role" "scheduler" {
  name = "${local.function_name}-scheduler"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action    = "sts:AssumeRole"
        Effect    = "Allow"
        Principal = { Service = "scheduler.amazonaws.com" }
        Condition = { StringEquals = { "aws:SourceAccount" = local.account_id } }
      }
    ]
  })
}

resource "aws_iam_role_policy" "scheduler" {
  name_prefix = "${local.function_name}-scheduler-"
  role        = aws_iam_role.scheduler.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = aws_lambda_function.dispatch.arn
      }
    ]
  })
}

resource "aws_scheduler_schedule" "dispatch" {
  name                         = local.function_name
  schedule_expression          = var.schedule_expression
  schedule_expression_timezone = var.schedule_expression_timezone

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.dispatch.arn
    role_arn = aws_iam_role.scheduler.arn
  }
}

resource "aws_cloudwatch_metric_alarm" "dispatch_failed" {
  count = var.alarm_sns_topic_arn != null ? 1 : 0

  alarm_name        = "${local.function_name}-failed"
  alarm_description = "The scheduled dispatch of the ${var.workflow} workflow of ${var.repository} failed. Read the log group /aws/lambda/${local.function_name}."
  namespace         = "AWS/Lambda"
  # The scheduler invokes the function asynchronously, and Lambda retries a
  # failed invocation twice before it drops the event. A dropped event is a
  # schedule slot with no dispatch, whereas Errors also counts a failed attempt
  # that a retry recovered.
  metric_name         = "AsyncEventsDropped"
  dimensions          = { FunctionName = aws_lambda_function.dispatch.function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  treat_missing_data  = "notBreaching"

  alarm_actions = [var.alarm_sns_topic_arn]
}
