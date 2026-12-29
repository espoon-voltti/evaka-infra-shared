variable "name_prefix" {
  description = "Prefix for the lambda function, IAM role, EventBridge rule, and CloudWatch log group ARNs (e.g. \"evakaturku-prod\"). Avoids collisions when multiple stacks land in the same AWS account."
  type        = string
}

variable "account_id" {
  description = "AWS account ID, used for IAM resource ARNs."
  type        = string
}

variable "alarm_sns_topic_arn" {
  description = "SNS topic the lambda subscribes to for alarm-state-change notifications. Omit to disable SNS-triggered alarm forwarding."
  type        = string
  default     = null
}

variable "slack_webhook_ssm_name" {
  description = "Name of the SecureString SSM parameter holding the Slack webhook URL. Consumer creates and populates it."
  type        = string
}

variable "slack_channel" {
  description = "Slack channel to post to (e.g. \"#alerts\"), overriding the webhook's own default channel. Needed only where slack_webhook_ssm_name points at a webhook shared with other channels rather than one dedicated to this deployment."
  type        = string
  default     = null
}

variable "slack_username" {
  description = "Sender name shown on the Slack messages, overriding the webhook's own default. Set to null to keep the webhook's own name instead. Honored only by legacy incoming webhooks (the same ones slack_channel needs)."
  type        = string
  default     = "Alert System"
}

variable "slack_webhook_kms_arn" {
  description = "KMS key ARN for SSM decrypt. Empty means the SSM parameter is encrypted with the AWS-managed aws/ssm key, in which case no kms:Decrypt grant is created."
  type        = string
  default     = ""
}

variable "log_group_names" {
  description = <<-EOT
    CloudWatch log groups the lambda scans for errors and uses for trace-id deep-links.
    Empty turns the scheduled log scan off entirely — no EventBridge schedule and no
    logs:StartQuery grant — leaving an alarm-forwarder-only deployment. The query
    itself is eVaka-specific (loggerName filters, `at evaka.` stack frames), so other
    consumers normally want it off.
  EOT
  type        = list(string)
  default     = []
}

variable "log_sources" {
  description = <<-EOT
    Additional log sources for the scheduled error scan, keyed by an arbitrary
    short name used to label its Slack messages (e.g. "service", "api-gateway").
    Independent of and additive to log_group_names: each source runs its own
    Insights query, since `format` selects a different field mapping per source
    rather than the fixed eVaka one log_group_names uses.

    log_group_name_prefixes grants logs:StartQuery/DescribeLogGroups on a
    wildcarded ARN and has the lambda call DescribeLogGroups at invocation time
    to resolve actual log group names, so a source can be wired up before the
    log groups it will match exist, and picks up new ones with no redeploy.
    log_group_names grants on exact ARNs, for log groups known at apply time.
    At least one of the two must be set.

    audit_event_codes and audit_match_filters apply to the "evaka-audit" format,
    which reports the audit entries a source names instead of scanning for
    errors. Each source is one rule: the event codes to report, and optional
    raw Insights filter lines that narrow which of them matter.

    channel overrides the account's Slack channel for this source alone, for a
    source whose volume belongs somewhere other than the app's own channel.
  EOT
  type = map(object({
    log_group_names           = optional(list(string), [])
    log_group_name_prefixes   = optional(list(string), [])
    format                    = string
    throw_site_package_prefix = optional(string, "")
    extra_noise_filters       = optional(list(string), [])
    audit_event_codes         = optional(list(string), [])
    audit_match_filters       = optional(list(string), [])
    channel                   = optional(string)
  }))
  default = {}

  validation {
    condition     = alltrue([for s in var.log_sources : contains(["logback-json", "pino-json", "nginx", "django", "ssm-session-audit", "evaka-audit"], s.format)])
    error_message = "log_sources[*].format must be \"logback-json\", \"pino-json\", \"nginx\", \"django\", \"ssm-session-audit\" or \"evaka-audit\"."
  }

  validation {
    condition     = alltrue([for s in var.log_sources : length(s.log_group_names) > 0 || length(s.log_group_name_prefixes) > 0])
    error_message = "Each log_sources entry needs at least one of log_group_names or log_group_name_prefixes."
  }

  validation {
    condition     = alltrue([for s in var.log_sources : s.format != "evaka-audit" || length(s.audit_event_codes) > 0])
    error_message = "A log_sources entry with format \"evaka-audit\" needs at least one audit_event_codes value: without one it would match every audit entry."
  }
}

variable "log_subscriptions" {
  description = <<-EOT
    CloudWatch Logs subscription filters delivering a log group's events to the
    lambda as they arrive, keyed by a short name that becomes the filter name's
    suffix. Unlike a log_sources scan, nothing is missed for arriving late, and
    every matching event is reported rather than one per alarm state change.

    format selects the handler: "cloudtrail" reads an organization trail's
    CloudWatch Logs copy and reports the security-relevant events in the
    lambda's rule table (lambda/subscriptions/cloudtrail.mjs). filter_pattern
    narrows what is delivered; the default delivers every event and leaves the
    matching to the handler. account_names (account id => name) names accounts
    in the messages; an account missing from it is shown by id. channel
    overrides the account's Slack channel for this subscription alone.

    rules adds the subscription's own rules, checked after the table. A rule
    reports the events in events (event source => event names) except those any
    of its unless conditions holds for: a dotted field of the event that starts
    with prefix or contains contains. A condition on a field the event does not
    have never holds. include_failed = false leaves out calls that failed. help,
    when set, is posted once under the rule's lines in each message. The rules
    reach the lambda in its environment, which holds 4 KB in all.

    A log group takes at most two subscription filters, counting any it already
    has.
  EOT
  type = map(object({
    log_group_name = string
    format         = string
    filter_pattern = optional(string, "")
    account_names  = optional(map(string), {})
    channel        = optional(string)
    rules = optional(list(object({
      title          = string
      help           = optional(string)
      events         = map(list(string))
      include_failed = optional(bool, true)
      unless = optional(list(object({
        field    = string
        prefix   = optional(string)
        contains = optional(string)
      })), [])
    })), [])
  }))
  default = {}

  validation {
    condition     = alltrue([for s in var.log_subscriptions : contains(["cloudtrail"], s.format)])
    error_message = "log_subscriptions[*].format must be \"cloudtrail\"."
  }

  validation {
    condition = alltrue(flatten([
      for s in var.log_subscriptions : [
        for rule in s.rules : [
          for condition in rule.unless : condition.prefix != null || condition.contains != null
        ]
      ]
    ]))
    error_message = "log_subscriptions[*].rules[*].unless[*] must set prefix or contains."
  }
}

variable "event_alerts" {
  description = <<-EOT
    EventBridge rules whose matching events the lambda posts to Slack one by
    one as they happen, keyed by a short name that becomes the rule name's
    suffix. For events that need a person at once and have no metric to alarm
    on.

    event_pattern is the rule's event pattern (JSON). title is the message
    headline. runbook is Slack mrkdwn shown under "What to do", in which
    {region}, {account} and {resource} become the event's own. fields adds
    message fields, each a label and a dotted path into the event (e.g.
    "detail.responseElements.deletionDate"); a field the event lacks is left
    out. resource_path is the dotted path to the resource the alert is about,
    for when the default (the first resource of a CloudTrail event, else the
    event's first resource) is not it. channel overrides the account's Slack
    channel for this alert alone.

    The rules see events of the lambda's own region only; the event-forwarder
    module brings another region's events here.
  EOT
  type = map(object({
    event_pattern = string
    title         = string
    runbook       = optional(string, "")
    fields = optional(list(object({
      label = string
      path  = string
    })), [])
    resource_path = optional(string)
    channel       = optional(string)
  }))
  default = {}

  validation {
    condition     = alltrue([for key in keys(var.event_alerts) : can(regex("^[a-z0-9-]+$", key))])
    error_message = "event_alerts keys may contain only lowercase letters, digits and hyphens, since they become part of rule names and permission statement IDs."
  }

  validation {
    condition     = alltrue([for alert in var.event_alerts : can(jsondecode(alert.event_pattern))])
    error_message = "event_alerts[*].event_pattern must be JSON."
  }
}

variable "log_query_seconds" {
  description = "Sliding window length for the log-error scan (seconds). The 5-minute EventBridge schedule is hardcoded; the lambda's overlap and CloudWatch-indexing-delay constants assume that cadence."
  type        = number
  default     = 300
}

variable "metric_alarms" {
  description = <<-EOT
    CloudWatch metric alarms to create, keyed by a short name (used as the alarm-name suffix after name_prefix). Each alarm routes its ALARM/OK transitions to alarm_sns_topic_arn, which the lambda forwards to Slack — so alarm_sns_topic_arn must be set when this is non-empty. Mirrors the relevant aws_cloudwatch_metric_alarm arguments; defaults suit a "Sum over 1h > 0" failure-count alarm. Set notify_on_ok = false to suppress the green "recovered" Slack message (the alarm still transitions OK internally and re-fires on the next breach) — appropriate for one-off "something failed" alarms.
  EOT
  type = map(object({
    namespace           = string
    metric_name         = string
    comparison_operator = optional(string, "GreaterThanThreshold")
    threshold           = optional(number, 0)
    statistic           = optional(string, "Sum")
    period              = optional(number, 3600)
    evaluation_periods  = optional(number, 1)
    datapoints_to_alarm = optional(number, null)
    treat_missing_data  = optional(string, "notBreaching")
    dimensions          = optional(map(string), {})
    alarm_description   = optional(string, "")
    notify_on_ok        = optional(bool, true)
  }))
  default = {}
}

variable "backup_failed_alarm_enabled" {
  description = "Create the built-in 'backup-failed' alarm and route it to Slack: it fires when, within an hour, an AWS Backup backup job fails or expires (could not start within its start window) or a copy job fails (AWS/Backup NumberOfBackupJobsFailed + NumberOfBackupJobsExpired + NumberOfCopyJobsFailed > 0). Enabled by default; automatically skipped when alarm_sns_topic_arn is null (no destination to route to). Set to false to opt out, or to define a metric_alarms entry named backup-failed."
  type        = bool
  default     = true
}

variable "backup_failed_alarm_dimensions" {
  description = "Dimensions for the built-in backup-failed alarm. Empty watches the account-level AWS/Backup metrics of the provider region; set { BackupVaultName = \"...\" } to scope to one vault. Copy jobs are counted under their destination vault's name, so a vault-scoped alarm sees a copy's failure only when the destination vault has the same name."
  type        = map(string)
  default     = {}
}

variable "alarm_reminder_enabled" {
  description = "Schedule a daily Slack message listing the alarms still in ALARM state, so one that fired and was never fixed does not stay buried in the channel history. Only alarms with alarm_sns_topic_arn among their alarm actions are listed, which leaves out alarms that exist to drive something else (autoscaling, for one). Enabled by default; automatically skipped when alarm_sns_topic_arn is null. Set to false for an account whose red alarms are expected, such as one scaled to zero pending removal. The lambda still answers a manual invocation with {\"action\": \"alarm-reminder\"} when this is false."
  type        = bool
  default     = true
}

variable "alarm_reminder_schedule_expression" {
  description = "EventBridge schedule for the alarm reminder. The default runs once a day at 05:00 UTC."
  type        = string
  default     = "cron(0 5 * * ? *)"
}

variable "permissions_boundary" {
  description = "ARN of a permissions boundary policy to attach to the lambda's IAM role. Needed where the applying principal is itself under a boundary that denies iam:CreateRole unless the new role carries the same boundary."
  type        = string
  default     = null
}

variable "iam_role_path" {
  description = "Path of the lambda's IAM role. Changing it on an existing deployment replaces the role. Some accounts only let the applying principal create and pass roles under a given path, such as \"/workload/\"."
  type        = string
  default     = "/"
}
