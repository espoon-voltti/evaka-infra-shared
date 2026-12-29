import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'

import { ssmStub } from './stub-ssm.mjs'
import { cloudwatchLogsStub } from './stub-cloudwatch-logs.mjs'
import { cloudwatchStub } from './stub-cloudwatch.mjs'

// Set AWS_REGION before importing the module to avoid side-effect issues
// and to get deterministic URLs in buildLogInsightsUrl tests.
process.env.AWS_REGION = 'eu-west-1'

const {
  formatTimestamp,
  extractThrowSite,
  buildLogInsightsUrl,
  buildAlarmPayload,
  buildNotificationPayload,
  CLOUDTRAIL_RULES,
  compileRule,
  matchRule,
  formatPrincipal,
  groupMatches,
  buildEventsQuery,
  buildCloudTrailPayload,
  buildSessionDigestPayload,
  buildAlarmReminderPayload,
  listActiveAlarms,
  formatDateTime,
  formatDuration,
  buildAlarmConsoleUrl,
  buildAuditQuery,
  buildAuditEventPayload,
  resolveMatchedCount,
  formatErrorCount,
  formatRemainder,
  FORMAT_PRESETS,
  EVAKA_PRESET,
  NGINX_PRESET,
  DJANGO_PRESET,
  buildQueryParts,
  buildInsightsFields,
  discoverLogGroupNames,
  resolveSourceLogGroupNames,
  deriveSourceLabel,
  lookupPath,
  findResource,
  fillPlaceholders,
  buildCloudTrailEventUrl,
  buildEventAlertPayload
} = await import('./slack_notifier.mjs')

// The webhook cache is module-scope state in lib.mjs. Each caching test needs a
// pristine instance; a unique query string forces a fresh evaluation. postToSlack
// and getSlackWebhookUrl live in lib, so their caching tests re-import lib; the
// rest re-import the entry.
let moduleLoadCount = 0
function freshModule() {
  return import(`./slack_notifier.mjs?case=${moduleLoadCount++}`)
}
function freshLib() {
  return import(`./lib.mjs?case=${moduleLoadCount++}`)
}

// ---------------------------------------------------------------------------
// formatTimestamp
// ---------------------------------------------------------------------------
describe('formatTimestamp', () => {
  it('formats a valid ISO string to Finnish time with dots', () => {
    const result = formatTimestamp('2024-01-15T14:30:00Z')
    // Helsinki is UTC+2 in January (EET), so 14:30 UTC -> 16:30 local
    assert.equal(result, '16.30.00')
  })

  it('returns the input unchanged for an invalid date string', () => {
    assert.equal(formatTimestamp('not-a-date'), 'not-a-date')
  })

  it('returns the input unchanged for an empty string', () => {
    assert.equal(formatTimestamp(''), '')
  })
})

// ---------------------------------------------------------------------------
// extractThrowSite
// ---------------------------------------------------------------------------
describe('extractThrowSite', () => {
  it('extracts the throw site from a stack trace with an evaka frame', () => {
    const stack = [
      'java.lang.RuntimeException: boom',
      '\tat evaka.core.pis.PersonService.getPerson(PersonService.kt:42)',
      '\tat evaka.core.pis.PersonController.get(PersonController.kt:10)'
    ].join('\n')
    assert.equal(
      extractThrowSite(stack),
      'core.pis.PersonService.getPerson(PersonService.kt:42)'
    )
  })

  it('returns null when only framework frames are present', () => {
    const stack = [
      'java.lang.RuntimeException: boom',
      '\tat org.springframework.web.Foo.bar(Foo.java:1)',
      '\tat org.springframework.web.Baz.qux(Baz.java:2)'
    ].join('\n')
    assert.equal(extractThrowSite(stack), null)
  })

  it('skips ExceptionHandler frames and returns the next evaka frame', () => {
    const stack = [
      'java.lang.RuntimeException: boom',
      '\tat evaka.core.shared.ExceptionHandler.handle(ExceptionHandler.kt:10)',
      '\tat evaka.core.pis.PersonService.getPerson(PersonService.kt:42)'
    ].join('\n')
    assert.equal(
      extractThrowSite(stack),
      'core.pis.PersonService.getPerson(PersonService.kt:42)'
    )
  })

  it('returns null if the only evaka frame is an ExceptionHandler', () => {
    const stack = [
      'java.lang.RuntimeException: boom',
      '\tat evaka.core.shared.ExceptionHandler.handle(ExceptionHandler.kt:10)',
      '\tat org.springframework.web.Foo.bar(Foo.java:1)'
    ].join('\n')
    assert.equal(extractThrowSite(stack), null)
  })

  it('returns null for an empty string', () => {
    assert.equal(extractThrowSite(''), null)
  })

  it('uses a custom package prefix instead of the evaka default', () => {
    const stack = [
      'java.lang.RuntimeException: boom',
      '\tat evaka.core.pis.PersonService.getPerson(PersonService.kt:42)',
      '\tat com.example.app.VoucherService.grant(VoucherService.kt:10)'
    ].join('\n')
    assert.equal(
      extractThrowSite(stack, 'com.example.app'),
      'VoucherService.grant(VoucherService.kt:10)'
    )
  })

  it('treats dots in a custom prefix literally, not as a regex wildcard', () => {
    const stack = '\tat comXexampleXapp.Foo.bar(Foo.kt:1)'
    assert.equal(extractThrowSite(stack, 'com.example.app'), null)
  })
})

// ---------------------------------------------------------------------------
// buildQueryParts
// ---------------------------------------------------------------------------
describe('buildQueryParts', () => {
  const preset = FORMAT_PRESETS['logback-json']

  // The api-gateways log pino's `level` and the older `logLevel` into one log
  // group, so a filter on either field alone loses the other's errors.
  it('filters on the preset error level, with no AsyncJobPool mute by default', () => {
    const parts = buildQueryParts(preset, '', [])
    assert.equal(
      parts[0],
      'filter tolower(coalesce(logLevel, level)) = "error"'
    )
    assert.ok(!parts.some((p) => p.includes('AsyncJobPool')))
  })

  it('derives the AsyncJobPool mute from a throw-site package prefix', () => {
    const parts = buildQueryParts(preset, 'com.example.app', [])
    const muteFilter = parts.find((p) => p.includes('AsyncJobPool'))
    assert.ok(muteFilter)
    assert.ok(
      muteFilter.includes(
        'loggerName like /^com\\.example\\.app\\.shared\\.asyncjob\\.AsyncJobPool\\./'
      )
    )
  })

  it('accepts the other level field for a pino source', () => {
    const parts = buildQueryParts(FORMAT_PRESETS['pino-json'], '', [])
    assert.equal(
      parts[0],
      'filter tolower(coalesce(level, logLevel)) = "error"'
    )
  })

  // nginx has no level field, so a level filter would match nothing at all
  // and the source would look healthy while dropping every error.
  it('filters plain-text nginx logs on the severity tag', () => {
    const parts = buildQueryParts(NGINX_PRESET, '', [])
    assert.equal(
      parts[0],
      'filter @message like /\\[(emerg|alert|crit|error)\\]/'
    )
    assert.equal(
      buildInsightsFields(NGINX_PRESET),
      'fields @timestamp, @message'
    )
  })

  // gunicorn and Django write the level in different places into the same
  // stream, and a pattern that caught only one of them would report request
  // failures while missing worker kills, or the reverse.
  it('filters Django logs on both the gunicorn and the Django level position', () => {
    const parts = buildQueryParts(DJANGO_PRESET, '', [])
    assert.equal(
      parts[0],
      'filter @message like /(\\[(ERROR|CRITICAL)\\]| (ERROR|CRITICAL): )/'
    )
    assert.equal(
      buildInsightsFields(DJANGO_PRESET),
      'fields @timestamp, @message'
    )
  })

  it('appends extra noise filters verbatim', () => {
    const parts = buildQueryParts(preset, '', [
      'filter loggerName not like /^com\\.example\\.app\\.SESEmailClient/'
    ])
    assert.ok(
      parts.includes(
        'filter loggerName not like /^com\\.example\\.app\\.SESEmailClient/'
      )
    )
  })

  it('ends with a sort and a limit', () => {
    const parts = buildQueryParts(preset, '', [])
    assert.deepEqual(parts.slice(-2), ['sort @timestamp asc', 'limit 20'])
  })

  it('derives no AsyncJobPool mute for a format that has no such logger', () => {
    const parts = buildQueryParts(
      FORMAT_PRESETS['pino-json'],
      'com.example.app',
      []
    )
    assert.ok(!parts.some((p) => p.includes('AsyncJobPool')))
  })
})

// ---------------------------------------------------------------------------
// buildInsightsFields
// ---------------------------------------------------------------------------
describe('buildInsightsFields', () => {
  it('uses the logback-json field names', () => {
    const fields = buildInsightsFields(FORMAT_PRESETS['logback-json'])
    assert.ok(fields.includes('appName'))
    assert.ok(fields.includes('httpMethod'))
    assert.ok(fields.includes('logLevel'))
  })

  it('uses the pino-json field names', () => {
    const fields = buildInsightsFields(FORMAT_PRESETS['pino-json'])
    assert.ok(fields.includes('appName'))
    assert.ok(fields.includes('level'))
    assert.ok(!fields.includes('logLevel'))
  })

  // pino error entries carry no request context, so there is nothing to build a
  // "GET /foo" endpoint out of and the logger name has to stand in for it.
  it('falls back to the logger name as endpoint without request fields', () => {
    const fields = buildInsightsFields(FORMAT_PRESETS['pino-json'])
    assert.ok(fields.includes('name as endpoint'))
    assert.ok(!fields.includes('httpMethod'))
    assert.ok(!fields.includes('concat('))
  })
})

// ---------------------------------------------------------------------------
// discoverLogGroupNames
// ---------------------------------------------------------------------------
describe('discoverLogGroupNames', () => {
  beforeEach(() => {
    cloudwatchLogsStub.reset()
  })

  it('collects log group names for a single prefix', async () => {
    cloudwatchLogsStub.describeLogGroupsResponses = [
      { logGroups: [{ logGroupName: '/ecs/example-service' }] }
    ]
    const names = await discoverLogGroupNames(['/ecs/example-'])
    assert.deepEqual([...names], ['/ecs/example-service'])
  })

  it('follows pagination via nextToken', async () => {
    cloudwatchLogsStub.describeLogGroupsResponses = [
      { logGroups: [{ logGroupName: '/ecs/a' }], nextToken: 'page2' },
      { logGroups: [{ logGroupName: '/ecs/b' }] }
    ]
    const names = await discoverLogGroupNames(['/ecs/'])
    assert.deepEqual([...names].sort(), ['/ecs/a', '/ecs/b'])
  })

  it('unions and dedupes results across multiple prefixes', async () => {
    cloudwatchLogsStub.describeLogGroupsResponses = [
      { logGroups: [{ logGroupName: '/ecs/shared' }] },
      {
        logGroups: [
          { logGroupName: '/ecs/shared' },
          { logGroupName: '/ecs/other' }
        ]
      }
    ]
    const names = await discoverLogGroupNames(['/ecs/a-', '/ecs/b-'])
    assert.deepEqual([...names].sort(), ['/ecs/other', '/ecs/shared'])
  })
})

// ---------------------------------------------------------------------------
// resolveSourceLogGroupNames
// ---------------------------------------------------------------------------
describe('resolveSourceLogGroupNames', () => {
  beforeEach(() => {
    cloudwatchLogsStub.reset()
  })

  it('returns static names unchanged when there are no prefixes', async () => {
    const names = await resolveSourceLogGroupNames({
      log_group_names: ['/ecs/fixed'],
      log_group_name_prefixes: []
    })
    assert.deepEqual(names, ['/ecs/fixed'])
    assert.equal(cloudwatchLogsStub.calls.length, 0)
  })

  it('caps the list at what one query accepts, keeping the configured names', async () => {
    const discovered = Array.from({ length: 60 }, (_, i) => ({
      logGroupName: `/ecs/discovered-${i}`
    }))
    cloudwatchLogsStub.describeLogGroupsResponses = [{ logGroups: discovered }]

    const names = await resolveSourceLogGroupNames({
      log_group_names: ['/ecs/configured'],
      log_group_name_prefixes: ['/ecs/']
    })

    assert.equal(names.length, 50)
    assert.equal(names[0], '/ecs/configured')
  })

  it('merges discovered names with static ones, deduped', async () => {
    cloudwatchLogsStub.describeLogGroupsResponses = [
      {
        logGroups: [
          { logGroupName: '/ecs/fixed' },
          { logGroupName: '/ecs/new-service' }
        ]
      }
    ]
    const names = await resolveSourceLogGroupNames({
      log_group_names: ['/ecs/fixed'],
      log_group_name_prefixes: ['/ecs/']
    })
    assert.deepEqual(names.sort(), ['/ecs/fixed', '/ecs/new-service'])
  })
})

// ---------------------------------------------------------------------------
// deriveSourceLabel
// ---------------------------------------------------------------------------
describe('deriveSourceLabel', () => {
  it('prefixes the source name with the app/environment parsed off the log group', () => {
    assert.equal(
      deriveSourceLabel('service', ['/aws/ecs/example-staging/service']),
      'example-staging/service'
    )
  })

  it('falls back to the source name alone for a non-ECS log group name', () => {
    assert.equal(
      deriveSourceLabel('service', ['/ecs/example-service']),
      'service'
    )
  })

  it('falls back to the source name alone when several log groups resolve', () => {
    assert.equal(
      deriveSourceLabel('service', [
        '/aws/ecs/example-dev/service',
        '/aws/ecs/example-staging/service'
      ]),
      'service'
    )
  })

  it('falls back to the source name alone with no resolved log groups', () => {
    assert.equal(deriveSourceLabel('service', []), 'service')
  })
})

// ---------------------------------------------------------------------------
// buildLogInsightsUrl
// ---------------------------------------------------------------------------
describe('buildLogInsightsUrl', () => {
  it('produces a URL containing the encoded group name and query', () => {
    const url = buildLogInsightsUrl(
      'fields @timestamp',
      ['/ecs/my-service'],
      1000,
      2000,
      'eu-west-1'
    )
    assert.ok(
      url.startsWith('https://eu-west-1.console.aws.amazon.com/cloudwatch/home')
    )
    assert.ok(url.includes('logsV2:logs-insights'))
    // The log group should appear somewhere in the URL (encoded)
    assert.ok(url.includes('ecs'))
    assert.ok(url.includes('my-service'))
    // The query text should appear (encoded)
    assert.ok(url.includes('fields'))
    assert.ok(url.includes('timestamp'))
    // Start / end times
    assert.ok(url.includes('1000000'))
    assert.ok(url.includes('2000000'))
  })

  it('includes all log groups when given multiple', () => {
    const url = buildLogInsightsUrl(
      'fields @timestamp',
      ['/ecs/service-a', '/ecs/service-b'],
      1000,
      2000,
      'eu-west-1'
    )
    assert.ok(url.includes('service-a'))
    assert.ok(url.includes('service-b'))
  })

  it('encodes special characters using the *XX hex scheme', () => {
    const url = buildLogInsightsUrl(
      'filter msg = "hello world" | sort',
      ['/ecs/svc'],
      1000,
      2000,
      'eu-west-1'
    )
    // Space (0x20) -> *20
    assert.ok(url.includes('*20'))
    // Double quote (0x22) -> *22
    assert.ok(url.includes('*22'))
    // Pipe (0x7c) -> *7c
    assert.ok(url.includes('*7c'))
  })
})

// ---------------------------------------------------------------------------
// buildAlarmPayload
// ---------------------------------------------------------------------------
describe('buildAlarmPayload', () => {
  it('produces red color and :red_circle: for ALARM state', () => {
    const payload = buildAlarmPayload(
      { AlarmName: 'test-alarm', NewStateValue: 'ALARM' },
      'eu-west-1'
    )
    assert.equal(payload.attachments[0].color, '#d32f2f')
    const sectionText = payload.attachments[0].blocks[0].text.text
    assert.ok(sectionText.includes(':red_circle:'))
  })

  it('produces green color and :large_green_circle: for OK state', () => {
    const payload = buildAlarmPayload(
      { AlarmName: 'test-alarm', NewStateValue: 'OK' },
      'eu-west-1'
    )
    assert.equal(payload.attachments[0].color, '#4caf50')
    const sectionText = payload.attachments[0].blocks[0].text.text
    assert.ok(sectionText.includes(':large_green_circle:'))
  })

  it("truncates reason longer than 300 characters with '...'", () => {
    const longReason = 'x'.repeat(400)
    const payload = buildAlarmPayload(
      {
        AlarmName: 'test-alarm',
        NewStateValue: 'ALARM',
        NewStateReason: longReason
      },
      'eu-west-1'
    )
    // Find the reason field in the fields section
    const fieldsBlock = payload.attachments[0].blocks.find(
      (b) => b.type === 'section' && b.fields
    )
    const reasonField = fieldsBlock.fields.find((f) =>
      f.text.startsWith('*Reason:*')
    )
    assert.ok(reasonField.text.endsWith('...'))
    // 300 chars of reason + "*Reason:*\n" prefix + "..."
    const reasonContent = reasonField.text.replace('*Reason:*\n', '')
    assert.equal(reasonContent.length, 303) // 300 + "..."
  })

  it('omits description, reason, and time fields when they are empty', () => {
    const payload = buildAlarmPayload(
      {
        AlarmName: 'test-alarm',
        NewStateValue: 'ALARM',
        AlarmDescription: '',
        NewStateReason: '',
        StateChangeTime: ''
      },
      'eu-west-1'
    )
    // There should be no section block with fields
    const fieldsBlock = payload.attachments[0].blocks.find(
      (b) => b.type === 'section' && b.fields
    )
    assert.equal(fieldsBlock, undefined)
  })

  it('uses AlarmDescription as the headline and shows reason and time fields', () => {
    const payload = buildAlarmPayload(
      {
        AlarmName: 'test-alarm',
        NewStateValue: 'ALARM',
        AlarmDescription: 'Backup failed in example-staging',
        NewStateReason: 'Threshold exceeded',
        StateChangeTime: '2024-01-15T14:30:00Z'
      },
      'eu-west-1'
    )
    // The description becomes the headline (not the technical "name is now STATE").
    const headline = payload.attachments[0].blocks[0].text.text
    assert.ok(headline.includes('Backup failed in example-staging'))
    assert.ok(!headline.includes('is now'))
    // It is not repeated as a field; only reason and time remain.
    const fieldsBlock = payload.attachments[0].blocks.find(
      (b) => b.type === 'section' && b.fields
    )
    assert.ok(fieldsBlock)
    assert.equal(fieldsBlock.fields.length, 2)
    assert.ok(!fieldsBlock.fields.some((f) => f.text.includes('Description')))
    assert.ok(fieldsBlock.fields[0].text.includes('Reason'))
    assert.ok(fieldsBlock.fields[1].text.includes('Time'))
  })

  it('prefixes "Recovered:" on an OK transition that has a description', () => {
    const payload = buildAlarmPayload(
      {
        AlarmName: 'test-alarm',
        NewStateValue: 'OK',
        AlarmDescription: 'Backup failed in example-staging'
      },
      'eu-west-1'
    )
    const headline = payload.attachments[0].blocks[0].text.text
    assert.ok(headline.includes(':large_green_circle:'))
    assert.ok(headline.includes('Recovered: Backup failed in example-staging'))
  })

  it('falls back to "name is now STATE" headline when description is absent', () => {
    const payload = buildAlarmPayload(
      { AlarmName: 'test-alarm', NewStateValue: 'ALARM' },
      'eu-west-1'
    )
    const headline = payload.attachments[0].blocks[0].text.text
    assert.ok(headline.includes('*test-alarm* is now *ALARM*'))
  })

  it('encodes special characters in alarm name for CloudWatch URL', () => {
    const payload = buildAlarmPayload(
      {
        AlarmName: 'alarm with spaces & special=chars',
        NewStateValue: 'ALARM'
      },
      'eu-west-1'
    )
    const linkBlock = payload.attachments[0].blocks.find(
      (b) =>
        b.type === 'section' && b.text?.text?.includes('View in CloudWatch')
    )
    const url = linkBlock.text.text.match(/<([^|]+)\|/)[1]
    // The alarm name should be URI-encoded
    assert.ok(
      url.includes(encodeURIComponent('alarm with spaces & special=chars'))
    )
    assert.ok(!url.includes('alarm with spaces'))
  })
})

// ---------------------------------------------------------------------------
// postToSlack — webhook URL caching
//
// Regression cover for the production incident where the SSM parameter held a
// placeholder ("changeit"). That value was cached for the lifetime of the warm
// Lambda container, so no Slack message was ever sent. A URL must be cached
// only after a POST through it has actually succeeded.
// ---------------------------------------------------------------------------
describe('postToSlack webhook caching', () => {
  let originalFetch
  let originalLog

  beforeEach(() => {
    originalFetch = globalThis.fetch
    originalLog = console.log
    console.log = () => {}
    ssmStub.reset()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    console.log = originalLog
  })

  it('does not cache the URL when fetch rejects', async () => {
    const { postToSlack } = await freshLib()
    ssmStub.parameterValue = 'changeit'
    globalThis.fetch = async () => {
      // An invalid URL makes fetch reject before returning a response — the
      // exact shape of the original incident.
      throw new TypeError('Failed to parse URL from changeit')
    }

    await assert.rejects(postToSlack({ text: 'hi' }))
    await assert.rejects(postToSlack({ text: 'hi' }))

    assert.equal(ssmStub.getParameterCalls, 2)
  })

  it('does not cache the URL on a non-2xx Slack response', async () => {
    const { postToSlack } = await freshLib()
    ssmStub.parameterValue = 'https://hooks.slack.com/services/REVOKED'
    globalThis.fetch = async () => ({
      ok: false,
      status: 404,
      text: async () => 'not found'
    })

    await assert.rejects(postToSlack({ text: 'hi' }))
    await assert.rejects(postToSlack({ text: 'hi' }))

    assert.equal(ssmStub.getParameterCalls, 2)
  })

  it('caches the URL after a successful POST and reuses it', async () => {
    const { postToSlack } = await freshLib()
    ssmStub.parameterValue = 'https://hooks.slack.com/services/OK'
    globalThis.fetch = async () => ({ ok: true, status: 200 })

    await postToSlack({ text: 'hi' })
    await postToSlack({ text: 'hi' })

    assert.equal(ssmStub.getParameterCalls, 1)
  })

  it('recovers without a restart after the SSM value is fixed', async () => {
    const { postToSlack } = await freshLib()
    ssmStub.parameterValue = 'changeit'
    globalThis.fetch = async (url) => {
      if (url === 'changeit') throw new TypeError('Failed to parse URL')
      return { ok: true, status: 200 }
    }

    await assert.rejects(postToSlack({ text: 'hi' }))

    ssmStub.parameterValue = 'https://hooks.slack.com/services/OK'
    await postToSlack({ text: 'hi' })

    assert.equal(ssmStub.getParameterCalls, 2)
  })
})

// ---------------------------------------------------------------------------
// getSlackWebhookUrl
// ---------------------------------------------------------------------------
describe('getSlackWebhookUrl', () => {
  beforeEach(() => {
    ssmStub.reset()
  })

  it('reads SSM every call and never caches on its own', async () => {
    const { getSlackWebhookUrl } = await freshLib()
    ssmStub.parameterValue = 'https://hooks.slack.com/services/OK'

    assert.equal(
      await getSlackWebhookUrl(),
      'https://hooks.slack.com/services/OK'
    )
    assert.equal(
      await getSlackWebhookUrl(),
      'https://hooks.slack.com/services/OK'
    )

    // Caching is postToSlack's responsibility, and only after a confirmed
    // POST — the getter alone must keep hitting SSM.
    assert.equal(ssmStub.getParameterCalls, 2)
  })
})

// ---------------------------------------------------------------------------
// resolveMatchedCount
// ---------------------------------------------------------------------------
describe('resolveMatchedCount', () => {
  it('returns recordsMatched rounded to an integer', () => {
    assert.equal(resolveMatchedCount({ recordsMatched: 23 }, 10), 23)
    assert.equal(resolveMatchedCount({ recordsMatched: 23.7 }, 10), 24)
  })

  it('falls back to resultsLength when statistics is missing', () => {
    assert.equal(resolveMatchedCount(null, 7), 7)
    assert.equal(resolveMatchedCount(undefined, 7), 7)
  })

  it('falls back to resultsLength when recordsMatched is not a number', () => {
    assert.equal(resolveMatchedCount({}, 5), 5)
  })
})

// ---------------------------------------------------------------------------
// formatErrorCount
// ---------------------------------------------------------------------------
describe('formatErrorCount', () => {
  it('formats the exact count and period', () => {
    assert.equal(formatErrorCount(23, 5), '23 error(s) in the last 5 minutes')
  })

  it('formats a single error the same way', () => {
    assert.equal(formatErrorCount(1, 5), '1 error(s) in the last 5 minutes')
  })
})

// ---------------------------------------------------------------------------
// formatRemainder
// ---------------------------------------------------------------------------
describe('formatRemainder', () => {
  it('reports the exact remainder when more matched than shown', () => {
    assert.equal(formatRemainder(23, 10), '_...and 13 more not shown_')
  })

  it('returns null when the shown count equals the matched count', () => {
    assert.equal(formatRemainder(10, 10), null)
  })

  it('returns null when fewer matched than shown', () => {
    assert.equal(formatRemainder(8, 10), null)
  })
})

// ---------------------------------------------------------------------------
// buildNotificationPayload
// ---------------------------------------------------------------------------
describe('buildSessionDigestPayload', () => {
  const row = (arn, target, sessions) => [
    { field: 'detail.userIdentity.arn', value: arn },
    { field: 'detail.requestParameters.target', value: target },
    { field: 'sessions', value: String(sessions) }
  ]

  it('groups sessions per user and target with a total', () => {
    const payload = buildSessionDigestPayload(
      [
        row(
          'arn:aws:sts::123:assumed-role/AWSReservedSSO_Admin/EXT-test.user@example.com',
          'i-abc',
          3
        ),
        row(
          'arn:aws:sts::123:assumed-role/Reader/reader@example.com',
          'i-def',
          1
        )
      ],
      ''
    )
    const blocks = payload.attachments[0].blocks
    assert.match(blocks[0].text.text, /:bell: \*4 SSM sessions started\*/)
    assert.equal(
      blocks[1].text.text,
      '• EXT-test.user@example.com (3) on i-abc\n• reader@example.com (1) on i-def'
    )
  })

  it('uses the singular form for one session and prefixes a label', () => {
    const payload = buildSessionDigestPayload(
      [row('root', 'i-abc', 1)],
      'example-prod'
    )
    assert.match(
      payload.attachments[0].blocks[0].text.text,
      /:bell: \*\[example-prod\] 1 SSM session started\*/
    )
    assert.equal(
      payload.attachments[0].blocks[1].text.text,
      '• root (1) on i-abc'
    )
  })
})

// ---------------------------------------------------------------------------
// buildAuditQuery
// ---------------------------------------------------------------------------
describe('buildAuditQuery', () => {
  it('matches one event code, newest first', () => {
    const query = buildAuditQuery(['EmployeeUpdateGlobalRoles'], [])
    assert.deepEqual(query.split('\n| '), [
      'fields @timestamp, @message',
      'filter eventCode in ["EmployeeUpdateGlobalRoles"]',
      'sort @timestamp desc',
      'limit 20'
    ])
  })

  it('matches any of several event codes', () => {
    const query = buildAuditQuery(['EmployeeCreate', 'EmployeeDelete'], [])
    assert.ok(
      query.includes('filter eventCode in ["EmployeeCreate", "EmployeeDelete"]')
    )
  })

  it('applies the match filters after the event code filter', () => {
    const query = buildAuditQuery(
      ['EmployeeUpdateGlobalRoles'],
      ['filter @message like /"globalRoles":\\[[^\\]]*"ADMIN"/']
    )
    assert.deepEqual(query.split('\n| ').slice(1, 3), [
      'filter eventCode in ["EmployeeUpdateGlobalRoles"]',
      'filter @message like /"globalRoles":\\[[^\\]]*"ADMIN"/'
    ])
  })
})

// ---------------------------------------------------------------------------
// buildAuditEventPayload
// ---------------------------------------------------------------------------
describe('buildAuditEventPayload', () => {
  // 14:30 UTC in January is 16.30.00 Helsinki time.
  const row = (entry) => [
    { field: '@timestamp', value: '2024-01-15T14:30:00Z' },
    {
      field: '@message',
      value: typeof entry === 'string' ? entry : JSON.stringify(entry)
    }
  ]

  it('reports the event, the actor, the target and the meta', () => {
    const payload = buildAuditEventPayload(
      [
        row({
          eventCode: 'EmployeeUpdateGlobalRoles',
          userId: 'user-1',
          targetId: 'employee-2',
          meta: { globalRoles: ['ADMIN'] }
        })
      ],
      'example-prod/admin-granted',
      1,
      'https://example.test/insights'
    )

    assert.equal(payload.attachments[0].color, '#ff9800')
    const blocks = payload.attachments[0].blocks
    assert.match(
      blocks[0].text.text,
      /:rotating_light: \*\[example-prod\/admin-granted\] 1 audit event\* in the last ~5 min/
    )
    assert.equal(
      blocks[1].text.text,
      '`16.30.00` *EmployeeUpdateGlobalRoles* by `user-1` on `employee-2`\n`{"globalRoles":["ADMIN"]}`'
    )
    assert.ok(blocks[2].text.text.includes('https://example.test/insights'))
  })

  it('uses the plural form and reports the events the limit left out', () => {
    const payload = buildAuditEventPayload(
      [
        row({ eventCode: 'EmployeeCreate' }),
        row({ eventCode: 'EmployeeCreate' })
      ],
      '',
      25,
      ''
    )
    const blocks = payload.attachments[0].blocks
    assert.match(blocks[0].text.text, /:rotating_light: \*25 audit events\*/)
    assert.equal(
      blocks[blocks.length - 1].text.text,
      '_...and 23 more not shown_'
    )
  })

  it('omits the identity and meta parts an entry does not carry', () => {
    const payload = buildAuditEventPayload(
      [row({ eventCode: 'EmployeeDelete', meta: {} })],
      '',
      1,
      ''
    )
    assert.equal(
      payload.attachments[0].blocks[1].text.text,
      '`16.30.00` *EmployeeDelete*'
    )
  })

  it('renders an entry that is not JSON as it stands', () => {
    const payload = buildAuditEventPayload(
      [row('a plain audit line')],
      '',
      1,
      ''
    )
    assert.equal(
      payload.attachments[0].blocks[1].text.text,
      '`16.30.00` a plain audit line'
    )
  })

  it('truncates meta too long to read in Slack', () => {
    const payload = buildAuditEventPayload(
      [row({ eventCode: 'EmployeeCreate', meta: { note: 'x'.repeat(400) } })],
      '',
      1,
      ''
    )
    const text = payload.attachments[0].blocks[1].text.text
    assert.ok(text.endsWith('...`'))
    assert.ok(text.length < 400)
  })
})

describe('buildNotificationPayload', () => {
  it('renders a subject as the headline and the text below it', () => {
    const payload = buildNotificationPayload(
      'Session on bastion',
      'SSM session'
    )
    assert.equal(payload.attachments[0].color, '#ff9800')
    const blocks = payload.attachments[0].blocks
    assert.equal(blocks.length, 2)
    assert.equal(blocks[0].text.text, ':bell: *SSM session*')
    assert.equal(blocks[1].text.text, 'Session on bastion')
  })

  it('renders a single block when there is no subject', () => {
    const payload = buildNotificationPayload('Virus found in an upload')
    const blocks = payload.attachments[0].blocks
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0].text.text, ':bell: Virus found in an upload')
  })

  it('truncates a body Slack would reject', () => {
    const payload = buildNotificationPayload('x'.repeat(5000))
    const text = payload.attachments[0].blocks[0].text.text
    assert.ok(text.endsWith('...'))
    assert.ok(text.length < 3000)
  })

  it('falls back to placeholder text for an empty body', () => {
    const payload = buildNotificationPayload('   ')
    assert.ok(
      payload.attachments[0].blocks[0].text.text.includes(
        'Notification with no message body'
      )
    )
  })
})

// ---------------------------------------------------------------------------
// handleSnsRecord
//
// The alarm topic carries both CloudWatch alarms and EventBridge rules that
// publish to it directly. Before this split, a non-alarm payload was parsed as
// an alarm and rendered as "Unknown alarm is now UNKNOWN".
// ---------------------------------------------------------------------------
describe('handleSnsRecord', () => {
  let originalFetch
  let originalLog
  let posted

  beforeEach(() => {
    originalFetch = globalThis.fetch
    originalLog = console.log
    console.log = () => {}
    posted = []
    globalThis.fetch = async (_url, init) => {
      posted.push(JSON.parse(init.body))
      return { ok: true, status: 200 }
    }
    ssmStub.reset()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    console.log = originalLog
  })

  it('formats a CloudWatch alarm message as an alarm', async () => {
    const { handleSnsRecord } = await freshModule()
    await handleSnsRecord({
      Sns: {
        Message: JSON.stringify({
          AlarmName: 'example-prod-rds-free-storage-space-critical',
          AlarmDescription: 'RDS instance is running out of disk space',
          NewStateValue: 'ALARM'
        })
      }
    })

    assert.equal(posted.length, 1)
    const headline = posted[0].attachments[0].blocks[0].text.text
    assert.ok(headline.includes(':red_circle:'))
    assert.ok(headline.includes('running out of disk space'))
  })

  it('renders an input-transformed string as a notification', async () => {
    const { handleSnsRecord } = await freshModule()
    await handleSnsRecord({
      Sns: { Message: JSON.stringify('SSM session started in 123456789012') }
    })

    assert.equal(posted.length, 1)
    const text = posted[0].attachments[0].blocks[0].text.text
    assert.ok(text.includes(':bell:'))
    assert.ok(text.includes('SSM session started'))
  })

  it('renders a non-JSON message as a notification', async () => {
    const { handleSnsRecord } = await freshModule()
    await handleSnsRecord({ Sns: { Message: 'plain text alert' } })

    assert.equal(posted.length, 1)
    assert.ok(
      posted[0].attachments[0].blocks[0].text.text.includes('plain text alert')
    )
  })

  it('renders a JSON object without AlarmName as a notification', async () => {
    const { handleSnsRecord } = await freshModule()
    await handleSnsRecord({
      Sns: { Message: JSON.stringify({ detail: 'some event' }) }
    })

    assert.equal(posted.length, 1)
    assert.ok(posted[0].attachments[0].blocks[0].text.text.includes(':bell:'))
  })
})

// ---------------------------------------------------------------------------
// handleLogCheck
// ---------------------------------------------------------------------------
// The eVaka scan's query is the module's pre-log_sources behaviour, which every
// existing eVaka environment's alerting depends on. Pinning it byte-for-byte is
// what makes it safe to fold this path into the generalized one later.
const EVAKA_INSIGHTS_FIELDS =
  'fields @timestamp, appName, if(not isempty(httpMethod) and not isempty(httpRoute), concat(httpMethod, " ", httpRoute), loggerName) as endpoint, logLevel, message, stackTrace'

const EVAKA_QUERY = [
  'fields @timestamp, @message',
  'filter tolower(logLevel) = "error"',
  'filter loggerName not like /^evaka\\.core\\.varda\\./',
  'filter not (exception = "UnableToExecuteStatementException" and (message like /staff_attendance_no_overlaps/ or message like /staff_attendance_plan_no_overlaps/))',
  'sort @timestamp asc',
  'limit 20'
].join('\n| ')

describe('handleLogCheck', () => {
  let originalLog

  beforeEach(() => {
    originalLog = console.log
    console.log = () => {}
    ssmStub.reset()
    cloudwatchLogsStub.reset()
  })

  afterEach(() => {
    console.log = originalLog
    delete process.env.LOG_GROUP_NAMES
  })

  it('queries the configured log groups with the eVaka query verbatim', async () => {
    process.env.LOG_GROUP_NAMES =
      '/aws/ecs/example-service,/aws/ecs/example-apigw'
    const { handleLogCheck } = await freshModule()

    await handleLogCheck('aws')

    const startQueryCall = cloudwatchLogsStub.calls.find(
      (c) => c.constructor.name === 'StartQueryCommand'
    )
    assert.equal(startQueryCall.input.queryString, EVAKA_QUERY)
    assert.deepEqual(startQueryCall.input.logGroupNames, [
      '/aws/ecs/example-service',
      '/aws/ecs/example-apigw'
    ])
  })

  // The deep-link query is the other half of the pinned behaviour: it selects
  // httpRoute where the Slack lines use path, and both fields really exist.
  it('builds the eVaka deep-link fields verbatim', () => {
    assert.equal(buildInsightsFields(EVAKA_PRESET), EVAKA_INSIGHTS_FIELDS)
  })

  it('does not query at all without configured log groups', async () => {
    const { handleLogCheck } = await freshModule()

    await handleLogCheck('aws')

    assert.equal(cloudwatchLogsStub.calls.length, 0)
  })
})

// ---------------------------------------------------------------------------
// runInsightsQuery
// ---------------------------------------------------------------------------
describe('runInsightsQuery', () => {
  beforeEach(() => {
    cloudwatchLogsStub.reset()
  })

  // Logs Insights sometimes holds a query in Scheduled for tens of seconds
  // before it runs; that is a slow query, not a failed one.
  it('keeps polling a query that is still Scheduled or Running', async () => {
    const { runInsightsQuery } = await freshLib()
    const rows = [[{ field: '@message', value: 'boom' }]]
    cloudwatchLogsStub.getQueryResultsResponses = [
      { status: 'Scheduled' },
      { status: 'Scheduled' },
      { status: 'Running' },
      { status: 'Complete', results: rows, statistics: null }
    ]

    const outcome = await runInsightsQuery(['/ecs/service'], 'q', 0, 1)

    assert.deepEqual(outcome.results, rows)
    assert.equal(
      cloudwatchLogsStub.calls.filter(
        (c) => c.constructor.name === 'GetQueryResultsCommand'
      ).length,
      4
    )
  })

  it('stops at the deadline and reports how far it got', async () => {
    const { runInsightsQuery } = await freshLib()
    cloudwatchLogsStub.getQueryResultsResponses = Array.from(
      { length: 20 },
      () => ({ status: 'Scheduled' })
    )

    const outcome = await runInsightsQuery(['/ecs/service'], 'q', 0, 1, {
      deadlineMs: 500
    })

    assert.equal(outcome.results, null)
    assert.equal(outcome.lastStatus, 'Scheduled')
    // Polls at about 0, 100 and 300 ms; the next backoff step would end past
    // the deadline, so it is not taken.
    assert.equal(outcome.attempts, 3)
    assert.ok(outcome.elapsedMs <= 500, `elapsed ${outcome.elapsedMs}ms`)
  })
})

// ---------------------------------------------------------------------------
// handleLogSourceCheck
// ---------------------------------------------------------------------------
describe('handleLogSourceCheck', () => {
  let originalFetch
  let originalLog
  let posted

  beforeEach(() => {
    originalFetch = globalThis.fetch
    originalLog = console.log
    console.log = () => {}
    posted = []
    globalThis.fetch = async (_url, init) => {
      posted.push(JSON.parse(init.body))
      return { ok: true, status: 200 }
    }
    ssmStub.reset()
    cloudwatchLogsStub.reset()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    console.log = originalLog
  })

  it('parses a logback-json source with its own field names and package prefix', async () => {
    const { handleLogSourceCheck } = await freshModule()
    const logLine = JSON.stringify({
      loggerName: 'com.example.app.SomeService',
      logLevel: 'ERROR',
      message: 'Something broke',
      exception: 'java.lang.RuntimeException',
      stackTrace:
        'java.lang.RuntimeException: boom\n\tat com.example.app.SomeService.doThing(SomeService.kt:10)',
      httpMethod: 'GET',
      path: '/api/foo',
      traceId: 'abc123'
    })
    cloudwatchLogsStub.getQueryResultsResponses = [
      {
        status: 'Complete',
        results: [
          [
            { field: '@timestamp', value: '2024-01-15T14:30:00Z' },
            { field: '@message', value: logLine }
          ]
        ],
        statistics: { recordsMatched: 1 }
      }
    ]

    await handleLogSourceCheck(
      'service',
      {
        log_group_names: ['/ecs/example-service'],
        log_group_name_prefixes: [],
        format: 'logback-json',
        throw_site_package_prefix: 'com.example.app',
        extra_noise_filters: []
      },
      'aws'
    )

    assert.equal(posted.length, 1)
    const text = posted[0].attachments[0].blocks
      .map((b) => b.text.text)
      .join('\n')
    assert.ok(text.includes('[service]'))
    assert.ok(text.includes('GET /api/foo'))
    assert.ok(text.includes('SomeService'))
    assert.ok(text.includes('SomeService.doThing(SomeService.kt:10)'))

    const startQueryCall = cloudwatchLogsStub.calls.find(
      (c) => c.constructor.name === 'StartQueryCommand'
    )
    assert.ok(
      startQueryCall.input.queryString.includes(
        'loggerName like /^com\\.example\\.app\\.shared\\.asyncjob\\.AsyncJobPool\\./'
      )
    )
  })

  it('labels the message with the app/environment when the log group follows the ECS convention', async () => {
    const { handleLogSourceCheck } = await freshModule()
    cloudwatchLogsStub.getQueryResultsResponses = [
      {
        status: 'Complete',
        results: [
          [
            { field: '@timestamp', value: '2024-01-15T14:30:00Z' },
            { field: '@message', value: JSON.stringify({ message: 'boom' }) }
          ]
        ],
        statistics: { recordsMatched: 1 }
      }
    ]

    await handleLogSourceCheck(
      'service',
      {
        log_group_names: ['/aws/ecs/example-staging/service'],
        log_group_name_prefixes: [],
        format: 'logback-json',
        throw_site_package_prefix: 'com.example.app',
        extra_noise_filters: []
      },
      'aws'
    )

    assert.equal(posted.length, 1)
    const header = posted[0].attachments[0].blocks[0].text.text
    assert.ok(header.includes('[example-staging/service]'))
  })

  it('parses a pino-json source using level/name instead of logLevel/loggerName', async () => {
    const { handleLogSourceCheck } = await freshModule()
    // Shaped after a real api-gateway error entry: pino's own `name`/`level`,
    // an appName from the logger's base fields, and no request context.
    const logLine = JSON.stringify({
      name: 'app',
      appName: 'example-api-gateway',
      level: 'error',
      message: 'Boom',
      exception: 'Error',
      stackTrace: 'Error: Boom\n    at handler (index.js:5:3)',
      traceId: 'abcdef'
    })
    cloudwatchLogsStub.getQueryResultsResponses = [
      {
        status: 'Complete',
        results: [
          [
            { field: '@timestamp', value: '2024-01-15T14:30:00Z' },
            { field: '@message', value: logLine }
          ]
        ],
        statistics: { recordsMatched: 1 }
      }
    ]

    await handleLogSourceCheck(
      'api-gateway',
      {
        log_group_names: ['/ecs/api-gateway'],
        log_group_name_prefixes: [],
        format: 'pino-json',
        throw_site_package_prefix: '',
        extra_noise_filters: []
      },
      'aws'
    )

    assert.equal(posted.length, 1)
    const text = posted[0].attachments[0].blocks
      .map((b) => b.text.text)
      .join('\n')
    assert.ok(text.includes('Error: Boom'))
    // No throw-site prefix configured: no stack-frame line is extracted.
    assert.ok(!text.includes('index.js'))

    const startQueryCall = cloudwatchLogsStub.calls.find(
      (c) => c.constructor.name === 'StartQueryCommand'
    )
    assert.ok(
      startQueryCall.input.queryString.includes(
        'tolower(coalesce(level, logLevel))'
      )
    )
    assert.ok(!startQueryCall.input.queryString.includes('AsyncJobPool'))
  })

  it('discovers log groups from a prefix before querying', async () => {
    const { handleLogSourceCheck } = await freshModule()
    cloudwatchLogsStub.describeLogGroupsResponses = [
      { logGroups: [{ logGroupName: '/ecs/example-service' }] }
    ]
    cloudwatchLogsStub.getQueryResultsResponses = [
      { status: 'Complete', results: [], statistics: { recordsMatched: 0 } }
    ]

    await handleLogSourceCheck(
      'service',
      {
        log_group_names: [],
        log_group_name_prefixes: ['/ecs/example-'],
        format: 'logback-json',
        throw_site_package_prefix: '',
        extra_noise_filters: []
      },
      'aws'
    )

    const startQueryCall = cloudwatchLogsStub.calls.find(
      (c) => c.constructor.name === 'StartQueryCommand'
    )
    assert.deepEqual(startQueryCall.input.logGroupNames, [
      '/ecs/example-service'
    ])
  })

  it('skips the scan without querying when no log groups resolve', async () => {
    const { handleLogSourceCheck } = await freshModule()

    await handleLogSourceCheck(
      'service',
      {
        log_group_names: [],
        log_group_name_prefixes: [],
        format: 'logback-json',
        throw_site_package_prefix: '',
        extra_noise_filters: []
      },
      'aws'
    )

    assert.equal(cloudwatchLogsStub.calls.length, 0)
    assert.equal(posted.length, 0)
  })

  // A real nginx line: plain text, no JSON, so the JSON branch must not eat it
  // and the message has to survive into Slack as written.
  it('reports plain-text nginx lines and honours a per-source channel', async () => {
    const { handleLogSourceCheck } = await freshModule()
    const nginxLine =
      '2026/09/30 01:31:15 [error] 29#29: *298345 directory index of "/static/assets/" is forbidden, client: 10.0.0.1'
    cloudwatchLogsStub.getQueryResultsResponses = [
      {
        status: 'Complete',
        results: [
          [
            { field: '@timestamp', value: '2026-09-30 01:31:15.000' },
            { field: '@message', value: nginxLine }
          ]
        ],
        statistics: { recordsMatched: 1 }
      }
    ]

    await handleLogSourceCheck(
      'frontend',
      {
        log_group_names: ['/aws/ecs/example-prod/frontend'],
        log_group_name_prefixes: [],
        format: 'nginx',
        throw_site_package_prefix: '',
        extra_noise_filters: [],
        channel: '#example-alerts'
      },
      'aws'
    )

    const query = cloudwatchLogsStub.calls.find(
      (c) => c.constructor.name === 'StartQueryCommand'
    ).input.queryString
    assert.match(
      query,
      /filter @message like \/\\\[\(emerg\|alert\|crit\|error\)\\\]\//
    )

    assert.equal(posted.length, 1)
    assert.equal(posted[0].channel, '#example-alerts')
    const blocks = posted[0].attachments[0].blocks
    assert.match(blocks[0].text.text, /\[example-prod\/frontend\] 1 error\(s\)/)
    assert.ok(blocks[1].text.text.includes('directory index of'))
  })

  // Both Django shapes in one window, from a log group that does not follow the
  // /aws/ecs/<app-env>/<component> convention, so the label falls back to the
  // source name alone.
  it('reports both gunicorn and Django plain-text lines', async () => {
    const { handleLogSourceCheck } = await freshModule()
    const gunicornLine =
      '[2026-09-24 18:00:41 +0300] [1] [ERROR] Worker (pid:602) was sent SIGKILL! Perhaps out of memory?'
    const djangoLine =
      '2026-09-27 04:01:35,509 django.request ERROR: Internal Server Error: /api/events/v1/event/example:abc123/'
    cloudwatchLogsStub.getQueryResultsResponses = [
      {
        status: 'Complete',
        results: [
          [
            { field: '@timestamp', value: '2026-09-24 15:00:41.000' },
            { field: '@message', value: gunicornLine }
          ],
          [
            { field: '@timestamp', value: '2026-09-27 01:01:35.509' },
            { field: '@message', value: djangoLine }
          ]
        ],
        statistics: { recordsMatched: 2 }
      }
    ]

    await handleLogSourceCheck(
      'service',
      {
        log_group_names: ['example-service-prod'],
        log_group_name_prefixes: [],
        format: 'django',
        throw_site_package_prefix: '',
        extra_noise_filters: [],
        channel: '#example-alerts'
      },
      'aws'
    )

    assert.equal(posted.length, 1)
    assert.equal(posted[0].channel, '#example-alerts')
    const blocks = posted[0].attachments[0].blocks
    assert.match(blocks[0].text.text, /\[service\] 2 error\(s\)/)
    assert.ok(blocks[1].text.text.includes('was sent SIGKILL'))
    assert.ok(blocks[2].text.text.includes('Internal Server Error'))
  })

  it('warns on Slack when the query never completes', async () => {
    const { handleLogSourceCheck } = await freshModule()
    cloudwatchLogsStub.getQueryResultsResponses = [
      { status: 'Failed', results: null, statistics: null }
    ]

    await handleLogSourceCheck(
      'service',
      {
        log_group_names: ['/ecs/service'],
        log_group_name_prefixes: [],
        format: 'logback-json',
        throw_site_package_prefix: '',
        extra_noise_filters: []
      },
      'aws'
    )

    assert.equal(posted.length, 1)
    const text = posted[0].attachments[0].blocks[0].text.text
    assert.ok(text.includes('log error query for "service" failed'))
  })
})

// ---------------------------------------------------------------------------
// handler (scheduled scan fan-out)
// ---------------------------------------------------------------------------
describe('handler on a scheduled event', () => {
  let originalFetch
  let originalLog
  let originalError
  let posted

  const context = {
    invokedFunctionArn:
      'arn:aws:lambda:eu-west-1:123456789012:function:test-slack-notifier'
  }

  beforeEach(() => {
    originalFetch = globalThis.fetch
    originalLog = console.log
    originalError = console.error
    console.log = () => {}
    console.error = () => {}
    posted = []
    globalThis.fetch = async (_url, init) => {
      posted.push(JSON.parse(init.body))
      return { ok: true, status: 200 }
    }
    ssmStub.reset()
    cloudwatchLogsStub.reset()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    console.log = originalLog
    console.error = originalError
    delete process.env.LOG_GROUP_NAMES
    delete process.env.LOG_SOURCES_JSON
  })

  // A source whose log groups cannot even be listed used to be indistinguishable
  // in Slack from one that found no errors.
  it('warns about a log source that cannot be run, without skipping the others', async () => {
    process.env.LOG_GROUP_NAMES = '/aws/ecs/example-service'
    process.env.LOG_SOURCES_JSON = JSON.stringify({
      service: {
        log_group_names: [],
        log_group_name_prefixes: ['/ecs/example-'],
        format: 'logback-json',
        throw_site_package_prefix: '',
        extra_noise_filters: []
      }
    })
    const { handler } = await freshModule()
    // No DescribeLogGroups response queued: the stub rejects, as a denied
    // listing would.
    cloudwatchLogsStub.getQueryResultsResponses = [
      { status: 'Complete', results: [], statistics: null }
    ]

    await handler({ source: 'aws.events' }, context)

    const commands = cloudwatchLogsStub.calls.map((c) => c.constructor.name)
    assert.ok(commands.includes('DescribeLogGroupsCommand'))
    assert.equal(
      commands.filter((n) => n === 'StartQueryCommand').length,
      1,
      'the eVaka scan should still have run its own query'
    )

    assert.equal(posted.length, 1)
    assert.ok(
      posted[0].attachments[0].blocks[0].text.text.includes(
        'log source "service" could not be run:'
      )
    )
  })

  // A query rejected after the log groups resolved (e.g. a bad time range)
  // used to report only the bare source name, indistinguishable in a
  // shared Slack channel from the same source failing in another environment.
  it('warns about a failed query under the environment-qualified label', async () => {
    process.env.LOG_SOURCES_JSON = JSON.stringify({
      service: {
        log_group_names: ['/aws/ecs/example-staging/service'],
        log_group_name_prefixes: [],
        format: 'logback-json',
        throw_site_package_prefix: '',
        extra_noise_filters: []
      }
    })
    cloudwatchLogsStub.startQueryError = new Error(
      "Query's end date and time is either before the log groups creation " +
        'time or exceeds the log groups log retention settings ([0,91])'
    )
    const { handler } = await freshModule()

    await handler({ source: 'aws.events' }, context)

    assert.equal(posted.length, 1)
    assert.ok(
      posted[0].attachments[0].blocks[0].text.text.includes(
        'log source "example-staging/service" could not be run:'
      )
    )
  })

  // The warning used to carry only the last status, so a query AWS kept queued
  // could not be told apart from one abandoned after a single poll.
  it('warns about a failed SSM session audit with how long it polled', async () => {
    process.env.LOG_SOURCES_JSON = JSON.stringify({
      'ssm-sessions': {
        log_group_names: ['/aws/events/example-ssm-sessions'],
        log_group_name_prefixes: [],
        format: 'ssm-session-audit',
        throw_site_package_prefix: '',
        extra_noise_filters: []
      }
    })
    cloudwatchLogsStub.getQueryResultsResponses = [
      { status: 'Failed', results: null, statistics: null }
    ]
    const originalWarn = console.warn
    console.warn = () => {}
    const { handler } = await freshModule()

    try {
      await handler({ source: 'aws.events' }, context)
    } finally {
      console.warn = originalWarn
    }

    assert.equal(posted.length, 1)
    assert.match(
      posted[0].attachments[0].blocks[0].text.text,
      /SSM session audit for "ssm-sessions" failed after 1 attempts in \d+ms \(last status: Failed\)/
    )
  })

  // A log group younger than the query window (just applied) makes StartQuery
  // reject the query outright. That window holds no data, so it must be silent,
  // not a page in every account for the first few minutes after rollout.
  it('stays silent when the log group is too new for the query window', async () => {
    process.env.LOG_SOURCES_JSON = JSON.stringify({
      'ssm-sessions': {
        log_group_names: ['/aws/events/example-ssm-sessions'],
        log_group_name_prefixes: [],
        format: 'ssm-session-audit',
        throw_site_package_prefix: '',
        extra_noise_filters: []
      }
    })
    cloudwatchLogsStub.startQueryError = Object.assign(
      new Error(
        "Query's end date and time is either before the log groups creation " +
          'time or exceeds the log groups log retention settings ([0,93])'
      ),
      { name: 'MalformedQueryException' }
    )
    const { handler } = await freshModule()

    await handler({ source: 'aws.events' }, context)

    assert.equal(posted.length, 0)
  })

  it('reports the audit entries a source names, with a console link', async () => {
    process.env.LOG_SOURCES_JSON = JSON.stringify({
      'admin-granted': {
        log_group_names: ['evaka-service-prod'],
        log_group_name_prefixes: [],
        format: 'evaka-audit',
        audit_event_codes: ['EmployeeUpdateGlobalRoles'],
        audit_match_filters: [
          'filter @message like /"globalRoles":\\[[^\\]]*"ADMIN"/'
        ]
      }
    })
    cloudwatchLogsStub.getQueryResultsResponses = [
      {
        status: 'Complete',
        results: [
          [
            { field: '@timestamp', value: '2024-01-15T14:30:00Z' },
            {
              field: '@message',
              value: JSON.stringify({
                eventCode: 'EmployeeUpdateGlobalRoles',
                userId: 'user-1',
                meta: { globalRoles: ['ADMIN'] }
              })
            }
          ]
        ],
        statistics: { recordsMatched: 1 }
      }
    ]
    const { handler } = await freshModule()

    await handler({ source: 'aws.events' }, context)

    const query = cloudwatchLogsStub.calls.find(
      (c) => c.constructor.name === 'StartQueryCommand'
    ).input.queryString
    assert.ok(
      query.includes('filter eventCode in ["EmployeeUpdateGlobalRoles"]')
    )
    assert.ok(query.includes('"globalRoles"'))

    assert.equal(posted.length, 1)
    const blocks = posted[0].attachments[0].blocks
    assert.match(blocks[0].text.text, /\[admin-granted\] 1 audit event\*/)
    assert.ok(blocks[1].text.text.includes('EmployeeUpdateGlobalRoles'))
    assert.ok(blocks[2].text.text.includes('logs-insights'))
  })

  it('warns about a failed audit event scan with how long it polled', async () => {
    process.env.LOG_SOURCES_JSON = JSON.stringify({
      'admin-granted': {
        log_group_names: ['evaka-service-prod'],
        log_group_name_prefixes: [],
        format: 'evaka-audit',
        audit_event_codes: ['EmployeeUpdateGlobalRoles'],
        audit_match_filters: []
      }
    })
    cloudwatchLogsStub.getQueryResultsResponses = [
      { status: 'Failed', results: null, statistics: null }
    ]
    const originalWarn = console.warn
    console.warn = () => {}
    const { handler } = await freshModule()

    try {
      await handler({ source: 'aws.events' }, context)
    } finally {
      console.warn = originalWarn
    }

    assert.equal(posted.length, 1)
    assert.match(
      posted[0].attachments[0].blocks[0].text.text,
      /Audit event scan for "admin-granted" failed after 1 attempts in \d+ms \(last status: Failed\)/
    )
  })
})

// ---------------------------------------------------------------------------
// formatDateTime / formatDuration
// ---------------------------------------------------------------------------
describe('formatDateTime', () => {
  it('renders date and time in Helsinki time', () => {
    assert.equal(
      formatDateTime(new Date('2026-10-13T00:12:00Z')),
      '2026-10-13 03:12'
    )
  })

  it('accepts an ISO string and passes an unparseable value through', () => {
    assert.equal(formatDateTime('2026-01-13T00:12:00Z'), '2026-01-13 02:12')
    assert.equal(formatDateTime('not a date'), 'not a date')
  })
})

describe('formatDuration', () => {
  it('shows the two largest units that apply', () => {
    assert.equal(formatDuration(5 * 60_000), '5 min')
    assert.equal(formatDuration(60 * 60_000), '1 h')
    assert.equal(formatDuration(125 * 60_000), '2 h 5 min')
    assert.equal(formatDuration(24 * 60 * 60_000), '1 d')
    assert.equal(
      formatDuration((3 * 24 * 60 + 4 * 60 + 30) * 60_000),
      '3 d 4 h'
    )
  })

  it('never goes negative for a timestamp slightly in the future', () => {
    assert.equal(formatDuration(-30_000), '0 min')
  })
})

describe('buildAlarmConsoleUrl', () => {
  it('builds the deep link for the partition', () => {
    assert.equal(
      buildAlarmConsoleUrl('a b', 'eusc-de-east-1', 'aws-eusc'),
      'https://eusc-de-east-1.console.amazonaws-eusc.eu/cloudwatch/deeplink.js?region=eusc-de-east-1#alarmsV2:alarm/a%20b'
    )
  })
})

// ---------------------------------------------------------------------------
// Alarm reminder
// ---------------------------------------------------------------------------
const TOPIC_ARN = 'arn:aws:sns:eu-west-1:123456789012:voltti-cloudwatch-alarms'

function redAlarm(name, overrides = {}) {
  return {
    AlarmName: name,
    AlarmActions: [TOPIC_ARN],
    StateValue: 'ALARM',
    StateTransitionedTimestamp: new Date('2026-10-13T00:12:00Z'),
    ...overrides
  }
}

describe('buildAlarmReminderPayload', () => {
  const now = new Date('2026-10-15T05:00:00Z')

  it('lists each alarm with a console link, description and age', () => {
    const payload = buildAlarmReminderPayload(
      [
        redAlarm('example-prod-rds-cpu', {
          AlarmDescription: 'RDS CPU is high'
        }),
        redAlarm('example-prod-no-description', {
          StateTransitionedTimestamp: new Date('2026-10-15T03:50:00Z')
        })
      ],
      'eu-west-1',
      'aws',
      now
    )

    const blocks = payload.attachments[0].blocks
    assert.equal(payload.attachments[0].color, '#d32f2f')
    assert.equal(
      blocks[0].text.text,
      ':red_circle: *2 alarms still in ALARM state*'
    )
    const lines = blocks[1].text.text.split('\n')
    assert.equal(
      lines[0],
      '• <https://eu-west-1.console.aws.amazon.com/cloudwatch/deeplink.js?region=eu-west-1#alarmsV2:alarm/example-prod-rds-cpu|example-prod-rds-cpu> — RDS CPU is high _(since 2026-10-13 03:12, 2 d 4 h)_'
    )
    assert.equal(
      lines[1],
      '• <https://eu-west-1.console.aws.amazon.com/cloudwatch/deeplink.js?region=eu-west-1#alarmsV2:alarm/example-prod-no-description|example-prod-no-description> _(since 2026-10-15 06:50, 1 h 10 min)_'
    )
    assert.equal(blocks[2].type, 'context')
  })

  it('uses the singular for one alarm and omits the age without a timestamp', () => {
    const payload = buildAlarmReminderPayload(
      [
        redAlarm('one', {
          StateTransitionedTimestamp: undefined,
          StateUpdatedTimestamp: undefined
        })
      ],
      'eu-west-1',
      'aws',
      now
    )
    const blocks = payload.attachments[0].blocks
    assert.equal(
      blocks[0].text.text,
      ':red_circle: *1 alarm still in ALARM state*'
    )
    assert.ok(!blocks[1].text.text.includes('since'))
  })

  it('caps the list and says how many were left out', () => {
    const alarms = Array.from({ length: 30 }, (_, i) => redAlarm(`alarm-${i}`))
    const payload = buildAlarmReminderPayload(alarms, 'eu-west-1', 'aws', now)
    const lines = payload.attachments[0].blocks[1].text.text.split('\n')
    assert.equal(lines.length, 26)
    assert.equal(lines[25], '_...and 5 more not shown_')
  })
})

describe('listActiveAlarms', () => {
  beforeEach(() => cloudwatchStub.reset())

  it('asks for red alarms of both types routed to the topic, across pages', async () => {
    cloudwatchStub.describeAlarmsResponses = [
      { MetricAlarms: [redAlarm('metric-1')], NextToken: 'page-2' },
      { CompositeAlarms: [redAlarm('composite-1')] }
    ]

    const alarms = await listActiveAlarms(TOPIC_ARN)

    assert.deepEqual(
      alarms.map((a) => a.AlarmName),
      ['metric-1', 'composite-1']
    )
    assert.equal(cloudwatchStub.calls.length, 2)
    assert.deepEqual(cloudwatchStub.calls[0].input, {
      StateValue: 'ALARM',
      ActionPrefix: TOPIC_ARN,
      AlarmTypes: ['CompositeAlarm', 'MetricAlarm'],
      NextToken: undefined
    })
    assert.equal(cloudwatchStub.calls[1].input.NextToken, 'page-2')
  })

  // ActionPrefix is a prefix match, so the API also returns alarms routed to
  // a topic whose name merely begins with ours.
  it('drops an alarm whose action only prefix-matches the topic', async () => {
    cloudwatchStub.describeAlarmsResponses = [
      {
        MetricAlarms: [
          redAlarm('ours'),
          redAlarm('theirs', { AlarmActions: [`${TOPIC_ARN}-other`] }),
          redAlarm('no-actions', { AlarmActions: undefined })
        ]
      }
    ]

    const alarms = await listActiveAlarms(TOPIC_ARN)
    assert.deepEqual(
      alarms.map((a) => a.AlarmName),
      ['ours']
    )
  })

  it('orders the longest-standing alarm first', async () => {
    cloudwatchStub.describeAlarmsResponses = [
      {
        MetricAlarms: [
          redAlarm('newer', {
            StateTransitionedTimestamp: new Date('2026-10-15T00:00:00Z')
          }),
          redAlarm('unknown-age', {
            StateTransitionedTimestamp: undefined,
            StateUpdatedTimestamp: undefined
          }),
          redAlarm('older', {
            StateTransitionedTimestamp: new Date('2026-10-01T00:00:00Z')
          })
        ]
      }
    ]

    const alarms = await listActiveAlarms(TOPIC_ARN)
    assert.deepEqual(
      alarms.map((a) => a.AlarmName),
      ['older', 'newer', 'unknown-age']
    )
  })
})

describe('handler on an alarm-reminder event', () => {
  let originalFetch
  let originalLog
  let originalError
  let posted

  const context = {
    invokedFunctionArn:
      'arn:aws:lambda:eu-west-1:123456789012:function:test-slack-notifier'
  }
  const event = { action: 'alarm-reminder' }

  beforeEach(() => {
    originalFetch = globalThis.fetch
    originalLog = console.log
    originalError = console.error
    console.log = () => {}
    console.error = () => {}
    posted = []
    globalThis.fetch = async (_url, init) => {
      posted.push(JSON.parse(init.body))
      return { ok: true, status: 200 }
    }
    ssmStub.reset()
    cloudwatchStub.reset()
    cloudwatchLogsStub.reset()
    process.env.ALARM_SNS_TOPIC_ARN = TOPIC_ARN
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    console.log = originalLog
    console.error = originalError
    delete process.env.ALARM_SNS_TOPIC_ARN
  })

  it('posts one message listing the red alarms and reports the count', async () => {
    cloudwatchStub.describeAlarmsResponses = [
      { MetricAlarms: [redAlarm('a'), redAlarm('b')] }
    ]
    const { handler } = await freshModule()

    const result = await handler(event, context)

    assert.deepEqual(result, { alarmCount: 2, posted: true })
    assert.equal(posted.length, 1)
    assert.ok(
      posted[0].attachments[0].blocks[0].text.text.includes(
        '2 alarms still in ALARM state'
      )
    )
    assert.equal(
      cloudwatchLogsStub.calls.length,
      0,
      'the reminder must not start the log scans'
    )
  })

  // A daily "all clear" would be noise; the count is for a manual invocation.
  it('posts nothing when no alarm is red', async () => {
    cloudwatchStub.describeAlarmsResponses = [{ MetricAlarms: [] }]
    const { handler } = await freshModule()

    const result = await handler(event, context)

    assert.deepEqual(result, { alarmCount: 0, posted: false })
    assert.equal(posted.length, 0)
  })

  // Silence after a failed listing would read as all clear.
  it('warns Slack when the alarms cannot be listed', async () => {
    cloudwatchStub.describeAlarmsError = new Error('AccessDeniedException')
    const { handler } = await freshModule()

    const result = await handler(event, context)

    assert.equal(result.posted, false)
    assert.equal(result.alarmCount, null)
    assert.ok(result.error.includes('AccessDeniedException'))
    assert.equal(posted.length, 1)
    const text = posted[0].attachments[0].blocks[0].text.text
    assert.ok(text.includes('*Alarm reminder failed*'))
    assert.ok(text.includes('the alarm reminder could not be run'))
  })

  it('does nothing without a topic to filter on', async () => {
    delete process.env.ALARM_SNS_TOPIC_ARN
    const { handler } = await freshModule()

    const result = await handler(event, context)

    assert.deepEqual(result, { alarmCount: 0, posted: false })
    assert.equal(cloudwatchStub.calls.length, 0)
    assert.equal(posted.length, 0)
  })
})

// ---------------------------------------------------------------------------
// CloudTrail subscription
// ---------------------------------------------------------------------------
const SSO_ADMIN = {
  type: 'AssumedRole',
  arn: 'arn:aws-eusc:sts::111111111111:assumed-role/AWSReservedSSO_AdministratorAccess_0123456789abcdef/someone@example.com',
  accountId: '111111111111'
}

function trailRecord(overrides) {
  return {
    eventVersion: '1.11',
    userIdentity: SSO_ADMIN,
    eventSource: 'iam.amazonaws.com',
    eventName: 'ListUsers',
    recipientAccountId: '111111111111',
    eventID: 'id-1',
    ...overrides
  }
}

describe('matchRule', () => {
  const cases = [
    [
      'root console sign-in',
      {
        userIdentity: { type: 'Root', arn: 'arn:aws:iam::111111111111:root' },
        eventName: 'ConsoleLogin',
        eventSource: 'signin.amazonaws.com',
        eventType: 'AwsConsoleSignIn'
      },
      'root-usage'
    ],
    // Order: a root user creating an access key is reported as root use.
    [
      'root creating an access key',
      { userIdentity: { type: 'Root' }, eventName: 'CreateAccessKey' },
      'root-usage'
    ],
    [
      'an IAM user signing in without MFA',
      {
        userIdentity: { type: 'IAMUser', userName: 'legacy' },
        eventName: 'ConsoleLogin',
        eventSource: 'signin.amazonaws.com',
        additionalEventData: { MFAUsed: 'No' },
        responseElements: { ConsoleLogin: 'Success' }
      },
      'console-login-without-mfa'
    ],
    [
      'an access key creation the SCP denied',
      { eventName: 'CreateAccessKey', errorCode: 'AccessDenied' },
      'iam-user-or-access-key-created'
    ],
    [
      'AdministratorAccess attached to a role',
      {
        eventName: 'AttachRolePolicy',
        requestParameters: {
          policyArn: 'arn:aws-eusc:iam::aws:policy/AdministratorAccess'
        }
      },
      'administrator-access-attached'
    ],
    [
      'event selectors changed on a trail',
      {
        eventSource: 'cloudtrail.amazonaws.com',
        eventName: 'PutEventSelectors'
      },
      'security-service-disabled'
    ],
    [
      'a configuration recorder reconfigured',
      {
        eventSource: 'config.amazonaws.com',
        eventName: 'PutConfigurationRecorder'
      },
      'security-service-disabled'
    ],
    [
      'a service detached from the organization',
      {
        eventSource: 'organizations.amazonaws.com',
        eventName: 'DisableAWSServiceAccess'
      },
      'security-service-disabled'
    ],
    [
      'a delegated administrator deregistered',
      {
        eventSource: 'organizations.amazonaws.com',
        eventName: 'DeregisterDelegatedAdministrator'
      },
      'security-service-disabled'
    ],
    [
      'a KMS key scheduled for deletion',
      { eventSource: 'kms.amazonaws.com', eventName: 'ScheduleKeyDeletion' },
      'kms-key-deletion-scheduled'
    ],
    [
      'an SCP updated',
      { eventSource: 'organizations.amazonaws.com', eventName: 'UpdatePolicy' },
      'organizations-changed'
    ],
    [
      'a user added to a group in the console',
      {
        eventSource: 'sso-directory.amazonaws.com',
        eventName: 'AddMemberToGroup'
      },
      'identity-center-changed'
    ],
    [
      'a user updated through the API',
      { eventSource: 'identitystore.amazonaws.com', eventName: 'UpdateUser' },
      'identity-center-changed'
    ],
    [
      'an account assignment created',
      {
        eventSource: 'sso.amazonaws.com',
        eventName: 'CreateAccountAssignment'
      },
      'identity-center-changed'
    ]
  ]

  for (const [description, overrides, expected] of cases) {
    it(`reports ${description} as ${expected}`, () => {
      assert.equal(matchRule(trailRecord(overrides))?.key, expected)
    })
  }

  const ignored = [
    ['a read-only IAM call', {}],
    [
      'root activity an AWS service performs',
      { userIdentity: { type: 'Root', invokedBy: 'cloudtrail.amazonaws.com' } }
    ],
    // Identity Center sign-ins never say whether MFA was used.
    [
      'an Identity Center console sign-in',
      {
        eventName: 'ConsoleLogin',
        eventSource: 'signin.amazonaws.com',
        responseElements: { ConsoleLogin: 'Success' }
      }
    ],
    [
      'a policy other than AdministratorAccess attached',
      {
        eventName: 'AttachRolePolicy',
        requestParameters: {
          policyArn: 'arn:aws:iam::aws:policy/ReadOnlyAccess'
        }
      }
    ],
    [
      'a same-named call to another service',
      { eventSource: 'ec2.amazonaws.com', eventName: 'DeleteMembers' }
    ]
  ]

  for (const [description, overrides] of ignored) {
    it(`ignores ${description}`, () => {
      assert.equal(matchRule(trailRecord(overrides)), null)
    })
  }

  it('has a unique key and a title for every rule', () => {
    const keys = CLOUDTRAIL_RULES.map((rule) => rule.key)
    assert.equal(new Set(keys).size, keys.length)
    assert.ok(CLOUDTRAIL_RULES.every((rule) => rule.title))
  })
})

describe('compileRule', () => {
  const rule = compileRule(
    {
      title: 'Role without the approved boundary',
      help: 'Give the role the approved boundary.',
      events: {
        'iam.amazonaws.com': [
          'CreateRole',
          'PutRolePermissionsBoundary',
          'DeleteRolePermissionsBoundary'
        ]
      },
      include_failed: false,
      unless: [
        {
          field: 'requestParameters.permissionsBoundary',
          prefix: null,
          contains: ':policy/approved/'
        },
        {
          field: 'requestParameters.path',
          prefix: '/aws-reserved/',
          contains: null
        }
      ]
    },
    0
  )
  const matches = (overrides) => rule.matches(trailRecord(overrides))

  it('carries the title and help into the message', () => {
    assert.equal(rule.title, 'Role without the approved boundary')
    assert.equal(rule.help, 'Give the role the approved boundary.')
  })

  it('matches a listed event that no condition excludes', () => {
    assert.ok(
      matches({
        eventName: 'CreateRole',
        requestParameters: { roleName: 'app-tasks', path: '/' }
      })
    )
  })

  // The conditions are on fields this event does not have.
  it('matches a listed event without the fields of the conditions', () => {
    assert.ok(
      matches({
        eventName: 'DeleteRolePermissionsBoundary',
        requestParameters: { roleName: 'app-tasks' }
      })
    )
  })

  it('leaves out an event a contains condition holds for', () => {
    assert.ok(
      !matches({
        eventName: 'PutRolePermissionsBoundary',
        requestParameters: {
          roleName: 'app-tasks',
          permissionsBoundary:
            'arn:aws:iam::111111111111:policy/approved/Boundary'
        }
      })
    )
  })

  it('leaves out an event a prefix condition holds for', () => {
    assert.ok(
      !matches({
        eventName: 'CreateRole',
        requestParameters: {
          roleName: 'AWSReservedSSO_Reader_0123456789abcdef',
          path: '/aws-reserved/sso.amazonaws.com/eu-west-1/'
        }
      })
    )
  })

  it('leaves out failed calls when include_failed is false', () => {
    assert.ok(
      !matches({
        eventName: 'CreateRole',
        errorCode: 'AccessDenied',
        requestParameters: { roleName: 'app-tasks', path: '/' }
      })
    )
  })

  it('reports failed calls by default', () => {
    const anyCall = compileRule(
      {
        title: 'Role created',
        events: { 'iam.amazonaws.com': ['CreateRole'] }
      },
      1
    )
    assert.ok(
      anyCall.matches(
        trailRecord({ eventName: 'CreateRole', errorCode: 'AccessDenied' })
      )
    )
  })

  it('ignores an event that is not listed', () => {
    assert.ok(!matches({ eventName: 'ListRoles' }))
    assert.ok(
      !matches({ eventSource: 'ec2.amazonaws.com', eventName: 'CreateRole' })
    )
  })

  it('is checked after the built-in rules', () => {
    const rootCall = trailRecord({
      userIdentity: { type: 'Root' },
      eventName: 'CreateRole',
      requestParameters: { roleName: 'app-tasks', path: '/' }
    })
    assert.equal(
      matchRule(rootCall, [...CLOUDTRAIL_RULES, rule]).key,
      'root-usage'
    )
  })
})

describe('formatPrincipal', () => {
  it('names the session and permission set of an Identity Center role', () => {
    assert.equal(
      formatPrincipal(SSO_ADMIN),
      'someone@example.com (AdministratorAccess)'
    )
  })

  it('names the role and session of any other assumed role', () => {
    assert.equal(
      formatPrincipal({
        type: 'AssumedRole',
        arn: 'arn:aws:sts::111111111111:assumed-role/AWSControlTowerExecution/session'
      }),
      'AWSControlTowerExecution/session'
    )
  })

  it('names root, IAM users and AWS services', () => {
    assert.equal(formatPrincipal({ type: 'Root' }), 'root')
    assert.equal(
      formatPrincipal({ type: 'IAMUser', userName: 'legacy' }),
      'IAM user legacy'
    )
    assert.equal(
      formatPrincipal({
        type: 'AWSService',
        invokedBy: 'config.amazonaws.com'
      }),
      'config.amazonaws.com'
    )
  })

  it('falls back to whatever identifies an unfamiliar identity type', () => {
    assert.equal(
      formatPrincipal({ type: 'IdentityCenterUser', userName: 'someone' }),
      'someone'
    )
    assert.equal(formatPrincipal(undefined), 'unknown')
  })
})

describe('groupMatches', () => {
  const at = (record, timestamp = 1_700_000_000_000) => ({ record, timestamp })
  const policyUpdate = (eventID, extra = {}) =>
    trailRecord({
      eventSource: 'organizations.amazonaws.com',
      eventName: 'UpdatePolicy',
      eventID,
      ...extra
    })

  it('folds one principal’s calls under one rule and account into a group', () => {
    const groups = groupMatches([
      at(policyUpdate('a'), 2000),
      at(policyUpdate('b'), 1000),
      at(policyUpdate('c', { eventName: 'AttachPolicy' }), 3000)
    ])

    assert.equal(groups.length, 1)
    assert.deepEqual(
      [...groups[0].eventNames],
      [
        ['UpdatePolicy', 2],
        ['AttachPolicy', 1]
      ]
    )
    assert.deepEqual(groups[0].eventIds, ['a', 'b', 'c'])
    assert.equal(groups[0].firstTimestamp, 1000)
  })

  it('keeps different accounts and principals apart', () => {
    const groups = groupMatches([
      at(policyUpdate('a')),
      at(policyUpdate('b', { recipientAccountId: '222222222222' })),
      at(policyUpdate('c', { userIdentity: { type: 'Root' } }))
    ])

    // The root call is reported under root-usage, not organizations-changed.
    assert.deepEqual(
      groups.map((g) => [g.rule.key, g.account]),
      [
        ['organizations-changed', '111111111111'],
        ['organizations-changed', '222222222222'],
        ['root-usage', '111111111111']
      ]
    )
  })

  it('names accounts from the map and counts error codes', () => {
    const [group] = groupMatches(
      [
        at(
          trailRecord({
            eventName: 'CreateAccessKey',
            errorCode: 'AccessDenied'
          })
        )
      ],
      { 111111111111: 'example-dev' }
    )

    assert.equal(group.account, 'example-dev')
    assert.deepEqual([...group.errorCodes], [['AccessDenied', 1]])
  })

  it('returns nothing when no record matches', () => {
    assert.deepEqual(groupMatches([at(trailRecord({}))]), [])
  })
})

describe('buildCloudTrailPayload', () => {
  const group = (overrides = {}) => ({
    rule: { key: 'root-usage', title: 'Root user used' },
    account: 'example-dev',
    principal: 'root',
    eventNames: new Map([['ConsoleLogin', 1]]),
    errorCodes: new Map(),
    eventIds: ['event-1'],
    firstTimestamp: Date.parse('2024-01-15T14:30:00Z'),
    ...overrides
  })

  it('shows the rule, account, events, principal and time of each group', () => {
    const payload = buildCloudTrailPayload([group()], {
      logGroup: 'trail-logs',
      region: 'eu-west-1'
    })
    const text = payload.attachments[0].blocks[0].text.text

    assert.ok(text.includes('*Root user used* in *example-dev*'))
    assert.ok(text.includes('`ConsoleLogin` by `root` at 16.30.00'))
    assert.ok(!text.includes('failed'))
  })

  it('shows counts and failures', () => {
    const payload = buildCloudTrailPayload(
      [
        group({
          eventNames: new Map([['CreateAccessKey', 3]]),
          errorCodes: new Map([['AccessDenied', 3]])
        })
      ],
      { logGroup: 'trail-logs' }
    )
    const text = payload.attachments[0].blocks[0].text.text

    assert.ok(text.includes('`CreateAccessKey` ×3'))
    assert.ok(text.includes('failed: `AccessDenied` ×3'))
  })

  it('links the batch’s events in Logs Insights', () => {
    const payload = buildCloudTrailPayload([group()], {
      logGroup: 'trail-logs',
      region: 'eusc-de-east-1',
      partition: 'aws-eusc'
    })
    const link = payload.attachments[0].blocks[1].text.text

    assert.ok(link.includes('eusc-de-east-1.console.amazonaws-eusc.eu'))
    assert.ok(link.includes('event-1'))
    assert.ok(link.includes('trail-logs'))
  })

  it('caps the groups shown and says how many were left out', () => {
    const groups = Array.from({ length: 12 }, (_, i) =>
      group({ account: `account-${i}` })
    )
    const blocks = buildCloudTrailPayload(groups, {
      logGroup: 'trail-logs'
    }).attachments[0].blocks

    assert.equal(
      blocks.filter((b) => b.text?.text.includes('Root user')).length,
      10
    )
    assert.ok(blocks.some((b) => b.text?.text.includes('2 more not shown')))
  })

  it('adds the help of a rule once, however many of its groups are shown', () => {
    const rule = {
      key: 'subscription-0',
      title: 'Role without the approved boundary',
      help: 'Give the role the approved boundary.'
    }
    const blocks = buildCloudTrailPayload(
      [
        group({ rule, account: 'example-dev' }),
        group({ rule, account: 'example-prod' }),
        group()
      ],
      { logGroup: 'trail-logs' }
    ).attachments[0].blocks
    const helps = blocks.filter((b) =>
      b.text?.text.startsWith(':information_source:')
    )

    assert.equal(helps.length, 1)
    assert.ok(
      helps[0].text.text.includes(
        '*Role without the approved boundary*: Give the role the approved boundary.'
      )
    )
  })

  it('queries the events by id', () => {
    assert.ok(
      buildEventsQuery(['a', 'b']).includes('filter eventID in ["a", "b"]')
    )
  })
})

describe('handler on a log subscription event', () => {
  let originalFetch
  let originalLog
  let originalWarn
  let posted
  let fetchResponse

  const context = {
    invokedFunctionArn:
      'arn:aws:lambda:eu-west-1:123456789012:function:test-slack-notifier'
  }

  function subscriptionEvent(batch) {
    return {
      awslogs: {
        data: gzipSync(JSON.stringify(batch)).toString('base64')
      }
    }
  }

  function dataMessage(records, filterName = 'test-slack-notifier-cloudtrail') {
    return {
      messageType: 'DATA_MESSAGE',
      logGroup: 'trail-logs',
      subscriptionFilters: [filterName],
      logEvents: records.map((record, i) => ({
        id: `log-${i}`,
        timestamp: 1_700_000_000_000 + i,
        message: JSON.stringify(record)
      }))
    }
  }

  beforeEach(() => {
    originalFetch = globalThis.fetch
    originalLog = console.log
    originalWarn = console.warn
    console.log = () => {}
    console.warn = () => {}
    posted = []
    fetchResponse = { ok: true, status: 200 }
    globalThis.fetch = async (_url, init) => {
      posted.push(JSON.parse(init.body))
      return fetchResponse
    }
    ssmStub.reset()
    process.env.LOG_SUBSCRIPTIONS_JSON = JSON.stringify({
      'test-slack-notifier-cloudtrail': {
        format: 'cloudtrail',
        channel: '#security',
        account_names: { 111111111111: 'example-dev' }
      }
    })
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    console.log = originalLog
    console.warn = originalWarn
    delete process.env.LOG_SUBSCRIPTIONS_JSON
  })

  it('posts matching events to the subscription’s channel', async () => {
    const { handler } = await freshModule()
    await handler(
      subscriptionEvent(
        dataMessage([
          trailRecord({ eventName: 'CreateAccessKey' }),
          trailRecord({ eventName: 'ListUsers' })
        ])
      ),
      context
    )

    assert.equal(posted.length, 1)
    assert.equal(posted[0].channel, '#security')
    const text = posted[0].attachments[0].blocks[0].text.text
    assert.ok(text.includes('in *example-dev*'))
    assert.ok(text.includes('`CreateAccessKey`'))
  })

  it('posts nothing for a batch without a match', async () => {
    const { handler } = await freshModule()
    await handler(subscriptionEvent(dataMessage([trailRecord({})])), context)

    assert.equal(posted.length, 0)
  })

  it('ignores the control message sent when the filter is created', async () => {
    const { handler } = await freshModule()
    await handler(
      subscriptionEvent({ messageType: 'CONTROL_MESSAGE', logEvents: [] }),
      context
    )

    assert.equal(posted.length, 0)
  })

  it("applies the subscription's own rules and posts their help", async () => {
    process.env.LOG_SUBSCRIPTIONS_JSON = JSON.stringify({
      'test-slack-notifier-cloudtrail': {
        format: 'cloudtrail',
        channel: '#security',
        account_names: {},
        rules: [
          {
            title: 'Role created',
            help: 'Check the role.',
            events: { 'iam.amazonaws.com': ['CreateRole'] },
            include_failed: true,
            unless: []
          }
        ]
      }
    })
    const { handler } = await freshModule()
    await handler(
      subscriptionEvent(
        dataMessage([trailRecord({ eventName: 'CreateRole' })])
      ),
      context
    )

    assert.equal(posted.length, 1)
    const texts = posted[0].attachments[0].blocks.map((b) => b.text?.text)
    assert.ok(texts[0].includes('*Role created*'))
    assert.ok(
      texts.includes(':information_source: *Role created*: Check the role.')
    )
  })

  it('skips a batch from a subscription filter it has no entry for', async () => {
    const { handler } = await freshModule()
    await handler(
      subscriptionEvent(
        dataMessage([trailRecord({ eventName: 'CreateAccessKey' })], 'other')
      ),
      context
    )

    assert.equal(posted.length, 0)
  })

  // Lambda retries a failed asynchronous invocation, so the error must reach it.
  it('fails the invocation when Slack rejects the post', async () => {
    fetchResponse = { ok: false, status: 500, text: async () => 'down' }
    const { handler } = await freshModule()

    await assert.rejects(
      handler(
        subscriptionEvent(
          dataMessage([trailRecord({ eventName: 'CreateAccessKey' })])
        ),
        context
      ),
      /Failed to post to Slack/
    )
  })
})

// ---------------------------------------------------------------------------
// Event alerts
// ---------------------------------------------------------------------------

const KEY_ARN =
  'arn:aws:kms:eu-north-1:111111111111:key/1234abcd-12ab-34cd-56ef-1234567890ab'

// An EventBridge event as a forwarded eu-north-1 ScheduleKeyDeletion arrives.
function kmsDeletionEvent(detailOverrides = {}) {
  return {
    version: '0',
    id: 'evt-1',
    'detail-type': 'AWS API Call via CloudTrail',
    source: 'aws.kms',
    account: '111111111111',
    time: '2026-12-17T10:15:00Z',
    region: 'eu-north-1',
    resources: [],
    detail: {
      eventVersion: '1.11',
      userIdentity: SSO_ADMIN,
      eventSource: 'kms.amazonaws.com',
      eventName: 'ScheduleKeyDeletion',
      requestParameters: {
        keyId: '1234abcd-12ab-34cd-56ef-1234567890ab',
        pendingWindowInDays: 7
      },
      responseElements: {
        keyId: KEY_ARN,
        deletionDate: 'Dec 24, 2026, 12:00:00 AM',
        keyState: 'PendingDeletion'
      },
      resources: [
        { accountId: '111111111111', type: 'AWS::KMS::Key', ARN: KEY_ARN }
      ],
      eventID: 'ct-event-1',
      ...detailOverrides
    }
  }
}

const KMS_ALERT = {
  title: 'KMS key scheduled for deletion',
  namePrefix: 'example-utility',
  runbook:
    'Cancel it: `aws kms cancel-key-deletion --region {region} --key-id {resource}`',
  fields: [
    { label: 'Deletion date', path: 'detail.responseElements.deletionDate' }
  ],
  resourcePath: null,
  channel: null
}

function fieldTexts(payload) {
  return payload.attachments[0].blocks[0].fields.map((f) => f.text)
}

describe('lookupPath', () => {
  it('follows a dotted path through objects and arrays', () => {
    assert.equal(
      lookupPath(kmsDeletionEvent(), 'detail.resources.0.ARN'),
      KEY_ARN
    )
  })

  it('returns undefined for a path the event lacks', () => {
    assert.equal(
      lookupPath(kmsDeletionEvent(), 'detail.missing.deeper'),
      undefined
    )
  })
})

describe('findResource', () => {
  it('prefers the resource path of the alert', () => {
    const alert = { resourcePath: 'detail.requestParameters.keyId' }
    assert.equal(
      findResource(alert, kmsDeletionEvent()),
      '1234abcd-12ab-34cd-56ef-1234567890ab'
    )
  })

  it('falls back to the first CloudTrail resource when the path is missing', () => {
    const alert = { resourcePath: 'detail.requestParameters.nothing' }
    assert.equal(findResource(alert, kmsDeletionEvent()), KEY_ARN)
  })

  it('uses the resources of a non-CloudTrail event', () => {
    const event = { resources: ['arn:aws:guardduty:eu-west-1:1:detector/x'] }
    assert.equal(
      findResource({}, event),
      'arn:aws:guardduty:eu-west-1:1:detector/x'
    )
  })

  it('is empty when the event names no resource', () => {
    assert.equal(findResource({}, { resources: [] }), '')
  })
})

describe('fillPlaceholders', () => {
  it('replaces the known placeholders', () => {
    assert.equal(
      fillPlaceholders('{region} {account} {resource} {region}', {
        region: 'eu-north-1',
        account: '111111111111',
        resource: 'key-1'
      }),
      'eu-north-1 111111111111 key-1 eu-north-1'
    )
  })

  // A command with an empty --key-id would fail confusingly; the placeholder
  // at least shows what is missing.
  it('leaves a placeholder without a value as it is', () => {
    assert.equal(
      fillPlaceholders('--key-id {resource} {other}', { resource: '' }),
      '--key-id {resource} {other}'
    )
  })
})

describe('buildCloudTrailEventUrl', () => {
  it('links to the event in its own region', () => {
    assert.equal(
      buildCloudTrailEventUrl('ct-event-1', 'eu-north-1'),
      'https://eu-north-1.console.aws.amazon.com/cloudtrail/home?region=eu-north-1#/events/ct-event-1'
    )
  })

  it('uses the sovereign cloud console domain in aws-eusc', () => {
    assert.ok(
      buildCloudTrailEventUrl('id', 'eusc-de-east-1', 'aws-eusc').startsWith(
        'https://eusc-de-east-1.console.amazonaws-eusc.eu/'
      )
    )
  })
})

describe('buildEventAlertPayload', () => {
  it('shows a CloudTrail API call with its caller, resource and fields', () => {
    const payload = buildEventAlertPayload(KMS_ALERT, kmsDeletionEvent())
    const blocks = payload.attachments[0].blocks

    assert.equal(payload.attachments[0].color, '#d32f2f')
    assert.equal(
      blocks[0].text.text,
      ':rotating_light: *KMS key scheduled for deletion* in *example-utility*'
    )
    assert.deepEqual(fieldTexts(payload), [
      '*Action*\n`ScheduleKeyDeletion`',
      '*By*\n`someone@example.com (AdministratorAccess)`',
      `*Resource*\n\`${KEY_ARN}\``,
      '*Time*\n2026-12-17 12:15',
      '*Deletion date*\nDec 24, 2026, 12:00:00 AM'
    ])
  })

  it('fills the runbook with the region and resource of the event', () => {
    const payload = buildEventAlertPayload(KMS_ALERT, kmsDeletionEvent())
    assert.equal(
      payload.attachments[0].blocks[1].text.text,
      '*What to do*\nCancel it: ' +
        `\`aws kms cancel-key-deletion --region eu-north-1 --key-id ${KEY_ARN}\``
    )
  })

  it('links to the CloudTrail event and names the region and account', () => {
    const blocks = buildEventAlertPayload(KMS_ALERT, kmsDeletionEvent())
      .attachments[0].blocks
    assert.ok(blocks[2].text.text.includes('#/events/ct-event-1'))
    assert.ok(blocks[2].text.text.includes('region=eu-north-1'))
    assert.equal(blocks[3].type, 'context')
    assert.equal(
      blocks[3].elements[0].text,
      'eu-north-1 · account 111111111111'
    )
  })

  it('says when the call failed', () => {
    const payload = buildEventAlertPayload(
      KMS_ALERT,
      kmsDeletionEvent({ errorCode: 'AccessDeniedException' })
    )
    assert.equal(
      fieldTexts(payload)[0],
      '*Action*\n`ScheduleKeyDeletion` failed: `AccessDeniedException`'
    )
  })

  it('shows the type of another event and leaves out the CloudTrail link', () => {
    const payload = buildEventAlertPayload(
      { title: 'Finding', namePrefix: 'example-prod' },
      {
        'detail-type': 'GuardDuty Finding',
        region: 'eu-west-1',
        account: '222222222222',
        time: '2026-12-17T10:15:00Z',
        resources: ['arn:aws:guardduty:eu-west-1:222222222222:detector/x'],
        detail: { severity: 8 }
      }
    )
    const blocks = payload.attachments[0].blocks

    assert.deepEqual(fieldTexts(payload), [
      '*Event*\nGuardDuty Finding',
      '*Resource*\n`arn:aws:guardduty:eu-west-1:222222222222:detector/x`',
      '*Time*\n2026-12-17 12:15'
    ])
    assert.equal(blocks.length, 2)
    assert.equal(blocks[1].type, 'context')
  })

  it('escapes Slack markup in values taken from the event', () => {
    const payload = buildEventAlertPayload(
      { title: 'T', fields: [{ label: 'Name', path: 'detail.name' }] },
      { 'detail-type': 'X', detail: { name: '<!channel> & co' } }
    )
    assert.ok(fieldTexts(payload).includes('*Name*\n&lt;!channel&gt; &amp; co'))
  })

  it('shows an object field as JSON and leaves out a missing one', () => {
    const payload = buildEventAlertPayload(
      {
        title: 'T',
        fields: [
          { label: 'Params', path: 'detail.requestParameters' },
          { label: 'Missing', path: 'detail.nothing' }
        ]
      },
      { 'detail-type': 'X', detail: { requestParameters: { a: 1 } } }
    )
    assert.deepEqual(fieldTexts(payload), ['*Event*\nX', '*Params*\n{"a":1}'])
  })

  // Slack rejects a section with more than 10 fields, failing the whole post.
  it('keeps at most 10 fields', () => {
    const fields = Array.from({ length: 12 }, (_, i) => ({
      label: `F${i}`,
      path: 'detail.value'
    }))
    const payload = buildEventAlertPayload(
      { title: 'T', fields },
      { 'detail-type': 'X', detail: { value: 'v' } }
    )
    assert.equal(fieldTexts(payload).length, 10)
  })

  it('truncates a runbook that Slack would reject', () => {
    const payload = buildEventAlertPayload(
      { title: 'T', runbook: 'x'.repeat(5000) },
      { 'detail-type': 'X' }
    )
    assert.ok(payload.attachments[0].blocks[1].text.text.length < 3000)
  })

  it('has no runbook section without a runbook', () => {
    const blocks = buildEventAlertPayload({ title: 'T', runbook: '' }, {})
      .attachments[0].blocks
    assert.deepEqual(
      blocks.map((b) => b.type),
      ['section', 'context']
    )
  })
})

describe('handler on an event alert', () => {
  let originalFetch
  let originalLog
  let posted
  let fetchResponse

  const context = {
    invokedFunctionArn:
      'arn:aws:lambda:eu-west-1:123456789012:function:test-slack-notifier'
  }

  beforeEach(() => {
    originalFetch = globalThis.fetch
    originalLog = console.log
    console.log = () => {}
    posted = []
    fetchResponse = { ok: true, status: 200 }
    globalThis.fetch = async (_url, init) => {
      posted.push(JSON.parse(init.body))
      return fetchResponse
    }
    ssmStub.reset()
    process.env.SLACK_CHANNEL = '#alerts'
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    console.log = originalLog
    delete process.env.SLACK_CHANNEL
  })

  it('posts the alert to the channel of the account', async () => {
    const { handler } = await freshModule()
    await handler({ eventAlert: KMS_ALERT, event: kmsDeletionEvent() }, context)

    assert.equal(posted.length, 1)
    assert.equal(posted[0].channel, '#alerts')
    assert.ok(
      posted[0].attachments[0].blocks[0].text.text.includes(
        'KMS key scheduled for deletion'
      )
    )
  })

  it('posts to the channel of the alert when it has one', async () => {
    const { handler } = await freshModule()
    await handler(
      {
        eventAlert: { ...KMS_ALERT, channel: '#security' },
        event: kmsDeletionEvent()
      },
      context
    )

    assert.equal(posted[0].channel, '#security')
  })

  // Lambda retries a failed asynchronous invocation, so the error must reach it.
  it('fails the invocation when Slack rejects the post', async () => {
    fetchResponse = { ok: false, status: 500, text: async () => 'down' }
    const { handler } = await freshModule()

    await assert.rejects(
      handler({ eventAlert: KMS_ALERT, event: kmsDeletionEvent() }, context),
      /Failed to post to Slack/
    )
  })
})
