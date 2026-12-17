# event-forwarder

Forwards the events that match a set of EventBridge patterns from the
provider's region to an event bus in another region of the same account.

An EventBridge rule only sees events of its own region, and a rule's Lambda
target must be in that region too. To have one
[slack-notifier](../slack-notifier/README.md) post the
[event alerts](../slack-notifier/README.md#event-alerts-event_alerts) of
several regions, forward the other regions' events to the lambda's region,
where the slack-notifier's own rules match them again.

## What it creates

- One rule per pattern (`<name>-<key>`) on the region's default event bus,
  targeting `event_bus_arn`.
- An IAM role (`<name>-event-forwarder`) that EventBridge assumes to put the
  events on that bus.

## Usage

```hcl
module "event_forwarder_eu_north_1" {
  source = "git::https://github.com/espoon-voltti/evaka-infra-shared.git//modules/event-forwarder?ref=v25&depth=1"
  providers = {
    aws = aws.eu_north_1
  }

  name           = "example-utility-eu-north-1"
  event_patterns = module.slack_notifier.event_alert_patterns
  event_bus_arn  = "arn:aws:events:eu-west-1:${data.aws_caller_identity.current.account_id}:event-bus/default"
}
```

A forwarded event keeps its own `region` and `account`, so an alert's
`{region}` placeholder still names the region where it happened.

## Inputs

| Name                   | Type          | Required | Default | Description                                                                                       |
| ---------------------- | ------------- | -------- | ------- | ------------------------------------------------------------------------------------------------- |
| `name`                 | `string`      | yes      | n/a     | Prefix for the rule and role names. Include the region: role names are global.                    |
| `event_patterns`       | `map(string)` | yes      | n/a     | Event patterns (JSON) to forward, keyed by rule-name suffix. Normally `event_alert_patterns`.     |
| `event_bus_arn`        | `string`      | yes      | n/a     | Event bus in another region of the same account to forward to.                                    |
| `permissions_boundary` | `string`      | no       | `null`  | Permissions boundary for the role, for accounts whose applying principal requires one.            |
| `iam_role_path`        | `string`      | no       | `/`     | Path of the role, for accounts that only allow roles under a given path. Changing it replaces it. |
