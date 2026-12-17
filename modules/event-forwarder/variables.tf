variable "name" {
  description = "Prefix for the rule and IAM role names. Include the region (e.g. \"example-utility-eu-north-1\"): role names are global, so two forwarders in one account need different names."
  type        = string
}

variable "event_patterns" {
  description = "Event patterns (JSON) to forward, keyed by a short name that becomes the rule name's suffix. Normally a slack-notifier module's event_alert_patterns output."
  type        = map(string)
}

variable "event_bus_arn" {
  description = "ARN of the event bus in another region to forward the events to, normally the default bus of the region the slack-notifier lambda runs in. Must be in the same account."
  type        = string
}

variable "permissions_boundary" {
  description = "ARN of a permissions boundary policy to attach to the forwarding IAM role. Needed where the applying principal is itself under a boundary that denies iam:CreateRole unless the new role carries the same boundary."
  type        = string
  default     = null
}

variable "iam_role_path" {
  description = "Path of the forwarding IAM role. Changing it on an existing deployment replaces the role. Some accounts only let the applying principal create and pass roles under a given path, such as \"/workload/\"."
  type        = string
  default     = "/"
}
