# github-workflow-dispatch

Starts a GitHub Actions workflow on a schedule, by calling GitHub's
`workflow_dispatch` API from a Lambda. Use it in place of the workflow's own
`on: schedule` trigger, which GitHub can start hours late or skip.

## What it creates

- A Lambda (`<name_prefix>-github-workflow-dispatch`, Node.js 24, ARM64) that
  reads the credential from the SSM parameter `credential_ssm_name` and
  dispatches `workflow` of `repository` on `ref` with `inputs`.
- An EventBridge Scheduler schedule (`schedule_expression`, in
  `schedule_expression_timezone`, by default `Europe/Helsinki`) that invokes
  the Lambda, and an IAM role for each of the two.
- When `alarm_sns_topic_arn` is set, an alarm that fires when an invocation
  still fails after Lambda's two retries.

The consumer creates the SecureString parameter and puts the credential in
it. The credential is not in Terraform state, environment variables or the
Lambda zip.

## Credential

Either of these, with access to `repository` only:

- A fine-grained personal access token with the repository permission
  **Actions: read and write**. Leave `github_app_client_id` null.
- The private key (the `.pem` file GitHub gives) of a GitHub App with the
  repository permission **Actions: read and write**, installed on
  `repository`. Set `github_app_client_id` to the App's client ID. The Lambda
  makes an installation token for each run, limited to `repository` and to
  the Actions permission.

A token expires and must be replaced. An App's private key does not expire,
and the App does not belong to a person.

With the Actions write permission the credential can also start the
repository's other `workflow_dispatch` workflows, such as a production deploy.

## Testing

Invoke the Lambda synchronously to dispatch the workflow now and see the
result:

    aws lambda invoke --function-name <name_prefix>-github-workflow-dispatch /dev/stdout

The log line of a successful dispatch has the URL of the workflow run.
