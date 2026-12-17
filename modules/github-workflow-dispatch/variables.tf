variable "name_prefix" {
  description = "Prefix for the names of the lambda function, schedule, IAM roles and alarm (e.g. \"evakaturku-test-deploy\")."
  type        = string
}

variable "repository" {
  description = "Repository whose workflow to dispatch, as \"owner/name\"."
  type        = string

  validation {
    condition     = length(split("/", var.repository)) == 2
    error_message = "repository must be \"owner/name\"."
  }
}

variable "workflow" {
  description = "File name of the workflow to dispatch (e.g. \"deploy-test.yml\"). The workflow must have a workflow_dispatch trigger."
  type        = string
}

variable "ref" {
  description = "Branch or tag to run the workflow on."
  type        = string
  default     = "main"
}

variable "inputs" {
  description = "Inputs for the workflow_dispatch trigger. An input left out gets its default from the workflow."
  type        = map(string)
  default     = {}
}

variable "schedule_expression" {
  description = "EventBridge Scheduler expression for the dispatch, e.g. \"cron(22 17 ? * SUN-THU *)\"."
  type        = string
}

variable "schedule_expression_timezone" {
  description = "Time zone of schedule_expression."
  type        = string
  default     = "Europe/Helsinki"
}

variable "credential_ssm_name" {
  description = "Name of the SecureString SSM parameter holding the GitHub credential: a fine-grained personal access token, or the private key of the GitHub App named by github_app_client_id. The consumer creates and populates it."
  type        = string
}

variable "credential_kms_arn" {
  description = "ARN of the KMS key that encrypts the credential parameter. Null means the AWS-managed aws/ssm key, which needs no kms:Decrypt grant."
  type        = string
  default     = null
}

variable "github_app_client_id" {
  description = "Client ID of the GitHub App to authenticate as. Null means the credential parameter holds a personal access token."
  type        = string
  default     = null
}

variable "alarm_sns_topic_arn" {
  description = "SNS topic to notify when a dispatch fails after Lambda's retries. Null creates no alarm."
  type        = string
  default     = null
}
