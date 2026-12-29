# slack-notifier

Forwards CloudWatch alarm state changes and application log errors to Slack.

## What it creates

- An AWS Lambda function (`<name_prefix>-slack-notifier`, Node.js 24).
- An IAM role for the lambda with least-privilege access to the configured
  log groups, the Slack-webhook SSM parameter, and (optionally) the KMS key
  that encrypts it.
- An SNS subscription from `var.alarm_sns_topic_arn` to the lambda, so alarm
  state changes are formatted and posted to Slack. The alarm's
  `alarm_description` becomes the Slack **headline** (prefixed with `Recovered:`
  on the OK transition); alarms without a description fall back to
  `<alarm-name> is now <STATE>`. Console deep-links resolve in both the standard
  `aws` partition and AWS European Sovereign Cloud (`aws-eusc`).
- An EventBridge schedule (`cron(2/5 * * * ? *)`) that triggers the lambda to
  scan recent log entries and post what it finds, errors or the audit events a
  source watches — **only when `log_group_names` or `log_sources` is
  non-empty**. Each configured source (the fixed `log_group_names` scan, plus
  one per `log_sources` entry) runs its own Insights query and posts its own
  Slack message. The scans run
  concurrently, and a scan that fails outright — a denied query, more log
  groups than one query accepts — posts a warning rather than staying quiet,
  so a broken source is not mistaken for a clean one.
- A daily EventBridge schedule (`cron(0 5 * * ? *)` by default) that has the
  lambda list the alarms still in `ALARM` state and post them to Slack as one
  message, see [Alarm reminder](#alarm-reminder). CloudWatch notifies once per
  state change, so without this an alarm that fired days ago and was never
  fixed is only as visible as its original message. On by default, off with
  `alarm_reminder_enabled = false`.
- Optional EventBridge rules for **event alerts** (`var.event_alerts`), each
  posting the events it matches with a runbook, see
  [Event alerts](#event-alerts-event_alerts).
- Optional CloudWatch **metric alarms** (`var.metric_alarms`, plus a built-in
  backup-failed alarm via `var.backup_failed_alarm_enabled`) wired to
  `var.alarm_sns_topic_arn`, so metric breaches are forwarded to Slack through
  the same alarm path. No lambda change is needed — the lambda formats any
  standard CloudWatch alarm message.

The Slack webhook URL itself is not in Terraform state, environment
variables, or the lambda zip — only the **name** of the SSM parameter holding
it is. The consumer creates and populates the parameter out-of-band.

## What lands on the topic

Anything published to `alarm_sns_topic_arn` is forwarded, and the lambda picks
its format from the payload:

- A **CloudWatch alarm** notification (a JSON object with `AlarmName`) is
  rendered with its state colour, reason, time and a console deep-link.
- **Anything else** — a plain string or a JSON object without `AlarmName` — is
  rendered as a neutral notification. This is what lets an EventBridge rule
  publish straight to the topic for things that have no metric to alarm on
  (an SSM session starting, a GuardDuty malware finding), using an input
  transformer to turn the event into a readable sentence.

## Usage

```hcl
module "slack_notifier" {
  count  = var.slack_notifier_enabled ? 1 : 0
  source = "git::https://github.com/espoon-voltti/evaka-infra-shared.git//modules/slack-notifier?ref=v1&depth=1"

  name_prefix            = "${var.project}-${var.environment}"
  account_id             = var.account_id
  alarm_sns_topic_arn    = aws_sns_topic.alarm_topic.arn
  slack_webhook_ssm_name = aws_ssm_parameter.slack_webhook_url.name
  slack_webhook_kms_arn  = aws_kms_key.encryption.arn
  log_group_names = [
    "${var.project}-service-${var.environment}",
    "${var.project}-apigw-${var.environment}",
    "${var.project}-proxy-${var.environment}",
  ]

  # The built-in backup-failed alarm is enabled by default (set
  # backup_failed_alarm_enabled = false to opt out).

  # Additional custom metric alarms
  metric_alarms = {
    apigw-5xx = {
      namespace   = "AWS/ApiGateway"
      metric_name = "5XXError"
      dimensions  = { ApiName = "${var.project}-${var.environment}" }
    }
  }
}
```

### Generalized log scanning (`log_sources`)

`log_group_names` runs a fixed query written for eVaka's own Logback field
names (`loggerName`, `logLevel`, `at evaka.` stack frames). `log_sources`
scans other applications' log groups with their own field names, one Insights
query per source, independent of and additive to `log_group_names`:

```hcl
log_sources = {
  service = {
    log_group_name_prefixes   = ["/aws/ecs/${var.name_prefix}/service"]
    format                    = "logback-json"
    throw_site_package_prefix = "com.example.app"
  }
  api-gateway = {
    log_group_name_prefixes = ["/aws/ecs/${var.name_prefix}/api-gateway"]
    format                  = "pino-json"
  }
}
```

- `format` selects a built-in field mapping: `"logback-json"` for a
  Logback/`logstash-logback-encoder` service (the same convention eVaka
  itself uses, just not hardcoded to eVaka's own field values), `"pino-json"`
  for a pino-based Node service. `"pino-json"` expects an api-gateway
  logger setup (`messageKey: 'message'`, a string `level` label, `appName` in
  the logger's base fields); its error entries carry no request context, so
  their Slack lines and the `endpoint` column show the logger name rather than
  a `METHOD /path`. `"nginx"` and `"django"` read plain text, which has no level
  field at all: each matches where its logger puts the level and reports the line
  as it stands. `"nginx"` matches the severity tag (`[emerg]`, `[alert]`,
  `[crit]`, `[error]`), which keeps out access-log lines for requests that merely
  contain the word. `"django"` matches both shapes a Django container writes to
  one stream: gunicorn's `[ERROR]`/`[CRITICAL]` and Django's own
  `<logger> ERROR:`/`CRITICAL:`. `"evaka-audit"` does not look for errors at all:
  it reports the audit entries a source names, see
  [Audit event watching](#audit-event-watching-evaka-audit).
- `log_group_name_prefixes` grants `logs:StartQuery` on a prefix-wildcarded ARN
  and has the lambda resolve actual log group names via `DescribeLogGroups` at
  invocation time, so a source can be wired up before the log groups it will
  match exist, and it picks up new ones with no redeploy. `log_group_names`
  grants on exact ARNs, for log groups already known at apply time. At least one
  of the two is required per source. Note that using any prefix also grants
  `logs:DescribeLogGroups` account-wide, because that call authorizes against an
  empty log-group name and cannot be scoped by prefix; it exposes log group
  metadata only, not log content.
- Scope each prefix to **one component**, not to the whole deployment. A source
  applies its single `format` to every log group it resolves, and the ECS
  convention `/aws/ecs/<name_prefix>/<container>` puts a Kotlin service, a pino
  api-gateway and an nginx frontend under one shared prefix. A log group whose
  entries don't match the source's `format` fails the error-level filter
  silently, so over-broad prefixes lose errors rather than reporting bogus ones.
- `throw_site_package_prefix` is your app's package name, e.g.
  `"com.example.app"`. Slack messages use it to show the line in your code where
  the error happened. For `"logback-json"` sources it also hides failed async
  jobs that will be retried, so only the final failure reaches Slack. That only
  works if your app logs them as
  `<prefix>.shared.asyncjob.AsyncJobPool.<pool id>` with a
  `meta.remainingAttempts` field. Otherwise nothing is hidden and nothing warns
  you, so check first. Leave this setting out to turn off both.
- `channel` posts this source's messages to a Slack channel of its own instead
  of the account's, for a source whose volume does not belong in the channel
  the application's own alerts go to. Query failures still warn in the
  account's channel.
- `extra_noise_filters` is a list of raw Insights `filter` lines, appended to
  the query verbatim, for noise rules specific to one app that don't fit the
  shared pattern above.
- Each source's Slack messages are labelled `[<source name>]`, e.g. `[service]`
  — except when the source resolves to exactly one log group matching the
  `/aws/ecs/<name>/<component>` convention, where the label becomes
  `[<name>/<source name>]` (e.g. `[example-staging/service]`).
  This distinguishes projects/environments sharing one Lambda and Slack
  channel (one account can host several) using the log group's own name rather
  than `name_prefix`, which is this Lambda's own account-level name and can
  differ from the environment that actually owns the log group.

### Audit event watching (`evaka-audit`)

A source with `format = "evaka-audit"` reports eVaka audit entries rather than
errors. One source is one rule:

```hcl
log_sources = {
  admin-granted = {
    log_group_names     = ["evaka-service-prod"]
    format              = "evaka-audit"
    audit_event_codes   = ["EmployeeUpdateGlobalRoles"]
    audit_match_filters = ["filter @message like /\"globalRoles\":\\[[^\\]]*\"ADMIN\"/"]
    channel             = "#security"
  }
}
```

- `audit_event_codes` lists the `eventCode` values to report. At least one is
  required: a source with none would report every audit entry the service
  writes.
- `audit_match_filters` are raw Insights `filter` lines, applied after the
  event-code filter, that narrow which of the matched entries matter. The
  example reports only the role updates that granted `ADMIN`.
- Each Slack line carries the entry's `eventCode`, its `userId` and `targetId`
  when present, and `meta` as JSON, followed by a link to the query in the
  console. An entry that is not JSON is shown as it stands.
- Insights flattens a JSON array into `meta.globalRoles.0`,
  `meta.globalRoles.1` and so on, so a filter cannot match an array's members
  by value. Match the raw line with `@message like`, as the example does.
- eVaka writes its audit entries into the service's own log group, which is
  normally also in `log_group_names`. Both scans read it independently: an audit
  entry carries no level field, so the error scan never reports one.
- The scan runs on the shared 5-minute schedule and query window, so a message
  arrives about 5 minutes after the event (the window ends one CloudWatch
  indexing delay in the past), and an entry near a window boundary can be
  reported twice.

### Log subscriptions (`log_subscriptions`)

A scheduled scan queries a fixed window of event time, so an entry that reaches
CloudWatch Logs after its window has been queried is never seen. That is fine
for application errors and not for security events, which CloudTrail delivers
5–15 minutes late. `log_subscriptions` instead attaches a CloudWatch Logs
subscription filter to a log group, and the group pushes each batch of events
to the lambda as it arrives:

```hcl
log_subscriptions = {
  cloudtrail = {
    log_group_name = "aws-controltower/CloudTrailLogs-abc-def"
    format         = "cloudtrail"
    account_names  = { "111111111111" = "example-dev" }
    channel        = "#security"
  }
}
```

The filter is named `<name_prefix>-slack-notifier-<key>`. A log group takes at
most two subscription filters, counting any another service already has on it.

`"cloudtrail"` is for an organization trail's CloudWatch Logs copy. Every event
is delivered (`filter_pattern = ""`) and matched against the rule table in
`lambda/subscriptions/cloudtrail.mjs`: root use, console sign-in without MFA,
IAM users and access keys created (SCP-denied attempts included),
`AdministratorAccess` attached, CloudTrail, GuardDuty, Security Hub or Config
turned off or detached from the organization, KMS key deletion, and
Organizations and Identity Center changes. Each batch with a match posts one
message, with one line per rule, account and principal (the role session name
and permission set of an Identity Center user), the event names with counts,
any error codes, and a Logs Insights link to the batch's events. Request
parameters, source addresses and user agents are left out of Slack.

A subscription can add rules of its own, checked after the table. A rule lists
the events it covers by event source, and leaves out those any of its `unless`
conditions holds for: a dotted field of the event that starts with `prefix` or
contains `contains`. A condition on a field the event does not have never
holds. `include_failed = false` leaves out calls that failed. The rule's `help`,
when set, is posted once under the rule's lines in each message:

```hcl
rules = [{
  title  = "Role without the approved boundary"
  help   = "Give the role the approved boundary in the Terraform that made it."
  events = {
    "iam.amazonaws.com" = ["CreateRole", "PutRolePermissionsBoundary", "DeleteRolePermissionsBoundary"]
  }
  include_failed = false
  unless = [
    { field = "requestParameters.permissionsBoundary", contains = ":policy/approved/" },
    { field = "requestParameters.path", prefix = "/aws-reserved/" },
  ]
}]
```

The rules reach the lambda in its environment, which holds 4 KB in all, so keep
them and their help short.

A failed post fails the invocation, so Lambda retries it twice; after that the
events are only in the log group. Watch the lambda's `Errors` metric to know
when that happened.

### Event alerts (`event_alerts`)

An event alert is an EventBridge rule whose every matching event the lambda
posts to Slack as it happens, for events that need a person at once and have no
metric to alarm on. Unlike an EventBridge rule publishing to the alarm topic,
the message has the alert's own title, the event's details as fields, and a
runbook saying what to do:

```hcl
event_alerts = {
  access-key-created = {
    event_pattern = jsonencode({
      source        = ["aws.iam"]
      "detail-type" = ["AWS API Call via CloudTrail"]
      detail        = { eventName = ["CreateAccessKey"] }
    })
    title   = "IAM access key created"
    runbook = <<-EOT
      1. If *By* is setting up a known integration, nothing more is needed.
      2. Otherwise delete the key in account {account}.
    EOT
    fields  = [{ label = "User", path = "detail.requestParameters.userName" }]
    channel = "#security"
  }
}
```

- The rule is named `<name_prefix>-slack-notifier-<key>`. Its input template
  sends the alert's settings to the lambda together with the whole event, so a
  new alert needs no lambda change.
- The message is the title and `name_prefix`, then fields. For a CloudTrail
  API call (`AWS API Call via CloudTrail`) they are the action (with the error
  code of a failed call), who made it (the role session name and permission set
  of an Identity Center user), the resource and the time; for any other event,
  its type, resource and time. The alert's own `fields` follow, up to ten
  fields in all. Last come the runbook under _What to do_, a link to the
  CloudTrail event when there is one, and the region and account.
- The runbook is Slack mrkdwn, in which `{region}`, `{account}` and
  `{resource}` become the event's own, so a command in it can be copied as it
  stands. The resource is the first resource of a CloudTrail event, else the
  event's first resource; `resource_path` names another one with a dotted path
  into the event.
- A failed post fails the invocation, and Lambda retries it twice; after that
  the event is lost. Watch the lambda's `Errors` metric to know when that
  happened.

CloudTrail delivers API calls to EventBridge only when a trail logs the
account's management events; an organization trail counts.

An EventBridge rule sees the events of its own region only. To alert on another
region's events, forward them to this lambda's region with the
[event-forwarder](../event-forwarder/README.md) module, giving it the
`event_alert_patterns` output, and the rules here match them again:

```hcl
module "event_forwarder_eu_north_1" {
  source    = "git::https://github.com/espoon-voltti/evaka-infra-shared.git//modules/event-forwarder?ref=v25&depth=1"
  providers = { aws = aws.eu_north_1 }

  name           = "example-utility-eu-north-1"
  event_patterns = module.slack_notifier.event_alert_patterns
  event_bus_arn  = "arn:aws:events:eu-west-1:${var.account_id}:event-bus/default"
}
```

### Alarm reminder

Once a day the lambda calls `DescribeAlarms` and posts one message listing
every alarm in `ALARM` state, oldest first, each with a console link, its
description and how long it has been red. Nothing is posted when no alarm is
red.

Only alarms whose **alarm actions include `alarm_sns_topic_arn`** are listed.
This is what tells an alarm meant for a human apart from one that exists to
drive something else, an autoscaling policy for one, which is red by design
whenever the thing it drives is idle. The reminder needs no ignore list: an
alarm that does not notify Slack when it fires is not reminded about either.

`DescribeAlarms` is regional, so the reminder covers the lambda's own region.
An alarm in another region that forwards to this lambda through a topic of its
own is not listed.

To run the reminder on demand, send the lambda the same event the schedule
sends. The result says how many alarms it found and whether it posted:

```sh
aws lambda invoke \
  --function-name <name_prefix>-slack-notifier \
  --cli-binary-format raw-in-base64-out \
  --payload '{"action":"alarm-reminder"}' \
  /dev/stdout
```

This works in an account that has `alarm_reminder_enabled = false` too: the
flag removes the schedule, not the lambda's `DescribeAlarms` grant.

### Metric alarms and region

`metric_alarms` and the built-in backup alarm are created in the **provider
region** of the module call, and the alarm/SNS topic must be in that same
region. CloudWatch metrics are per-region: AWS Backup publishes its job metrics
in the region where the job runs, so the backup alarm only covers backups taken
in its own region. A copy job runs in the region of the backup it copies, so
copies to another region or account are covered by the source region's alarm.
The metrics are published both per vault and without dimensions, so the
default (empty) `backup_failed_alarm_dimensions` watches every vault in the
region.

## Inputs

| Name                                 | Type           | Required | Default             | Description                                                                                                                                                                                                                                                        |
| ------------------------------------ | -------------- | -------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name_prefix`                        | `string`       | yes      | —                   | Prefix for the lambda function, IAM role, and EventBridge rule. Example: `"evakaturku-prod"`.                                                                                                                                                                      |
| `account_id`                         | `string`       | yes      | —                   | AWS account ID, used for IAM resource ARNs.                                                                                                                                                                                                                        |
| `alarm_sns_topic_arn`                | `string`       | yes      | —                   | SNS topic the lambda subscribes to for alarm state changes.                                                                                                                                                                                                        |
| `slack_webhook_ssm_name`             | `string`       | yes      | —                   | Name of the SecureString SSM parameter holding the Slack webhook URL.                                                                                                                                                                                              |
| `slack_channel`                      | `string`       | no       | `null`              | Slack channel to post to (e.g. `"#alerts"`), overriding the webhook's own default channel. Needed only where the webhook is shared with other channels rather than dedicated to this deployment.                                                                   |
| `slack_webhook_kms_arn`              | `string`       | no       | `""`                | KMS key ARN. Leave empty if the SSM parameter is encrypted with `aws/ssm`.                                                                                                                                                                                         |
| `log_group_names`                    | `list(string)` | no       | `[]`                | CloudWatch log groups to scan and to use for trace-id deep-links. Empty turns the scheduled scan off entirely (no schedule, no Insights grants), leaving an alarm-forwarder-only deployment. The query is eVaka-specific, so other consumers normally want it off. |
| `log_sources`                        | `map(object)`  | no       | `{}`                | Additional, per-source log scans for other applications' field-name conventions. See [Generalized log scanning](#generalized-log-scanning-log_sources).                                                                                                            |
| `log_subscriptions`                  | `map(object)`  | no       | `{}`                | Subscription filters pushing a log group's events to the lambda as they arrive. See [Log subscriptions](#log-subscriptions-log_subscriptions).                                                                                                                     |
| `event_alerts`                       | `map(object)`  | no       | `{}`                | EventBridge rules whose matching events are posted with a runbook. See [Event alerts](#event-alerts-event_alerts).                                                                                                                                                 |
| `log_query_seconds`                  | `number`       | no       | `300`               | Sliding window for the log-error scan (`log_group_names` and every `log_sources` entry). The 5-minute schedule is hardcoded and assumes this cadence.                                                                                                              |
| `metric_alarms`                      | `map(object)`  | no       | `{}`                | CloudWatch metric alarms to create, keyed by alarm-name suffix. Routed to `alarm_sns_topic_arn`. Per-alarm `notify_on_ok` (default `true`) controls whether the green "recovered" message is sent. See variable for fields/defaults.                               |
| `backup_failed_alarm_enabled`        | `bool`         | no       | `true`              | Built-in `backup-failed` alarm: a backup job failed or expired, or a copy job failed, within an hour (`NumberOfBackupJobsFailed` + `NumberOfBackupJobsExpired` + `NumberOfCopyJobsFailed` > 0). Auto-skipped when `alarm_sns_topic_arn` is null. `false` opts out. |
| `backup_failed_alarm_dimensions`     | `map(string)`  | no       | `{}`                | Dimensions for the built-in backup alarm. Empty = every vault in the region; set `{ BackupVaultName = "..." }` to scope to a vault. Copy jobs count under their destination vault's name.                                                                          |
| `alarm_reminder_enabled`             | `bool`         | no       | `true`              | Post a daily list of the alarms still in `ALARM` state whose actions include `alarm_sns_topic_arn`. Auto-skipped when the topic is null. Set `false` where red alarms are expected. See [Alarm reminder](#alarm-reminder).                                         |
| `alarm_reminder_schedule_expression` | `string`       | no       | `cron(0 5 * * ? *)` | EventBridge schedule for the alarm reminder.                                                                                                                                                                                                                       |
| `permissions_boundary`               | `string`       | no       | `null`              | ARN of a permissions boundary to attach to the lambda's IAM role, for accounts whose applying principal may only create roles that carry its own boundary.                                                                                                         |
| `iam_role_path`                      | `string`       | no       | `/`                 | Path of the lambda's IAM role, for accounts that only allow roles under a given path such as `/workload/`. Changing it replaces the role.                                                                                                                          |

When `metric_alarms` is non-empty, `alarm_sns_topic_arn` must be set (enforced
by a precondition). The built-in backup alarm instead self-skips when the topic
is null, so a default-on alarm never breaks a topic-less (log-scan-only)
consumer.

## Outputs

| Name                   | Description                                                                                   |
| ---------------------- | --------------------------------------------------------------------------------------------- |
| `lambda_function_arn`  | ARN of the slack-notifier lambda.                                                             |
| `lambda_function_name` | Name of the lambda.                                                                           |
| `metric_alarm_arns`    | Map of metric-alarm key to created alarm ARN.                                                 |
| `event_alert_patterns` | Event pattern of each event alert, keyed like `event_alerts`, for the event-forwarder module. |
