// EventBridge event handler: an event one of the event_alerts rules matched. The
// rule's input template wraps the whole event with the alert's own settings, so
// a new alert is Terraform configuration only.

import { REGION, postToSlack, formatDateTime, consoleDomain } from '../lib.mjs'
import { formatPrincipal } from '../subscriptions/cloudtrail.mjs'

const CLOUDTRAIL_DETAIL_TYPE = 'AWS API Call via CloudTrail'

// Slack rejects a section over 3000 characters or with over 10 fields, and the
// whole post fails with it.
const MAX_SECTION_LENGTH = 2900
const MAX_FIELDS = 10
const MAX_FIELD_LENGTH = 1900

export function lookupPath(object, path) {
  return path
    .split('.')
    .reduce((value, key) => (value == null ? undefined : value[key]), object)
}

function truncate(text, max) {
  return text.length > max ? text.slice(0, max) + '...' : text
}

// For text taken from the event: Slack reads &, < and > as markup.
function escapeMrkdwn(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function formatValue(value) {
  return escapeMrkdwn(typeof value === 'string' ? value : JSON.stringify(value))
}

function field(label, text) {
  return {
    type: 'mrkdwn',
    text: truncate(`*${label}*\n${text}`, MAX_FIELD_LENGTH)
  }
}

function isPresent(value) {
  return value !== undefined && value !== null && value !== ''
}

export function findResource(alert, event) {
  const candidates = [
    alert.resourcePath ? lookupPath(event, alert.resourcePath) : undefined,
    event.detail?.resources?.[0]?.ARN,
    event.resources?.[0]
  ]
  const resource = candidates.find(isPresent)
  return resource === undefined ? '' : String(resource)
}

export function fillPlaceholders(text, values) {
  return text.replace(/\{(region|account|resource)\}/g, (placeholder, name) =>
    isPresent(values[name]) ? values[name] : placeholder
  )
}

export function buildCloudTrailEventUrl(eventId, region, partition = 'aws') {
  return (
    `https://${region}.console.${consoleDomain(partition)}/cloudtrail/home` +
    `?region=${region}#/events/${encodeURIComponent(eventId)}`
  )
}

function eventFields(alert, event, resource) {
  const detail = event.detail ?? {}
  const fields = []

  if (event['detail-type'] === CLOUDTRAIL_DETAIL_TYPE) {
    const failed = detail.errorCode
      ? ` failed: \`${formatValue(detail.errorCode)}\``
      : ''
    fields.push(
      field('Action', `\`${formatValue(detail.eventName)}\`${failed}`)
    )
    fields.push(
      field('By', `\`${formatValue(formatPrincipal(detail.userIdentity))}\``)
    )
  } else if (event['detail-type']) {
    fields.push(field('Event', formatValue(event['detail-type'])))
  }
  if (resource) fields.push(field('Resource', `\`${formatValue(resource)}\``))
  if (event.time) fields.push(field('Time', formatDateTime(event.time)))

  for (const { label, path } of alert.fields ?? []) {
    const value = lookupPath(event, path)
    if (isPresent(value)) fields.push(field(label, formatValue(value)))
  }
  return fields.slice(0, MAX_FIELDS)
}

export function buildEventAlertPayload(alert, event, partition = 'aws') {
  const region = event.region ?? REGION
  const account = event.account ?? ''
  const resource = findResource(alert, event)
  const eventId = event.detail?.eventID

  const where = alert.namePrefix ? ` in *${alert.namePrefix}*` : ''
  const blocks = [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `:rotating_light: *${alert.title}*${where}`
      },
      fields: eventFields(alert, event, resource)
    }
  ]

  const runbook = (alert.runbook ?? '').trim()
  if (runbook) {
    const filled = fillPlaceholders(runbook, {
      region,
      account,
      resource: escapeMrkdwn(resource)
    })
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: truncate(`*What to do*\n${filled}`, MAX_SECTION_LENGTH)
      }
    })
  }

  if (eventId) {
    const url = buildCloudTrailEventUrl(eventId, region, partition)
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `<${url}|:mag: View in CloudTrail>` }
    })
  }

  const contextParts = [region, account && `account ${account}`].filter(Boolean)
  blocks.push({
    type: 'context',
    elements: [{ type: 'mrkdwn', text: contextParts.join(' · ') }]
  })

  return { attachments: [{ color: '#d32f2f', blocks }] }
}

// Errors propagate on purpose: Lambda retries a failed asynchronous invocation,
// which a caught error would cancel.
async function handle({ eventAlert, event }, partition) {
  const payload = buildEventAlertPayload(eventAlert, event ?? {}, partition)
  await postToSlack(payload, eventAlert.channel)
}

export default {
  name: 'event-alert',
  matches: (event) => 'eventAlert' in event,
  handle
}
