resource "aws_iam_role" "forwarder" {
  name                 = "${var.name}-event-forwarder"
  path                 = var.iam_role_path
  permissions_boundary = var.permissions_boundary

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action    = "sts:AssumeRole"
        Effect    = "Allow"
        Principal = { Service = "events.amazonaws.com" }
        Condition = {
          StringEquals = { "aws:SourceAccount" = split(":", var.event_bus_arn)[4] }
        }
      }
    ]
  })
}

resource "aws_iam_role_policy" "forwarder" {
  name = "put-events"
  role = aws_iam_role.forwarder.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "events:PutEvents"
        Resource = var.event_bus_arn
      }
    ]
  })
}

resource "aws_cloudwatch_event_rule" "forward" {
  for_each = var.event_patterns

  name          = "${var.name}-${each.key}"
  description   = "Forward matching events to ${var.event_bus_arn}"
  event_pattern = each.value
}

resource "aws_cloudwatch_event_target" "forward" {
  for_each = var.event_patterns

  rule     = aws_cloudwatch_event_rule.forward[each.key].name
  arn      = var.event_bus_arn
  role_arn = aws_iam_role.forwarder.arn
}
