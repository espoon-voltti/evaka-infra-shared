import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createVerify, generateKeyPairSync } from 'node:crypto'

import { ssmStub } from './stub-ssm.mjs'

const { handler } = await import('./dispatch.mjs')

let requests
let responses

globalThis.fetch = async (url, init) => {
  requests.push({
    url,
    method: init.method,
    authorization: init.headers.Authorization,
    body: init.body === undefined ? undefined : JSON.parse(init.body)
  })
  const { status, body } = responses.shift()
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status
  })
}

const DISPATCH_URL =
  'https://api.github.com/repos/example-org/example-infra/actions/workflows/deploy-test.yml/dispatches'

describe('handler', () => {
  beforeEach(() => {
    ssmStub.reset()
    requests = []
    responses = []
    process.env.REPOSITORY = 'example-org/example-infra'
    process.env.WORKFLOW = 'deploy-test.yml'
    process.env.REF = 'main'
    process.env.INPUTS_JSON = '{"version":"latest"}'
    process.env.CREDENTIAL_SSM_NAME = '/example-test/github/credential'
    delete process.env.GITHUB_APP_CLIENT_ID
  })

  it('dispatches the workflow with the token from the parameter', async () => {
    ssmStub.parameterValue = 'github_pat_example'
    responses.push({ status: 200, body: { workflow_run_id: 1 } })

    await handler()

    assert.deepEqual(ssmStub.calls, [
      { Name: '/example-test/github/credential', WithDecryption: true }
    ])
    assert.deepEqual(requests, [
      {
        url: DISPATCH_URL,
        method: 'POST',
        authorization: 'Bearer github_pat_example',
        body: {
          ref: 'main',
          inputs: { version: 'latest' },
          return_run_details: true
        }
      }
    ])
  })

  it('dispatches with an installation token when the parameter holds an App private key', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048
    })
    // GitHub hands out App private keys in PKCS#1 format.
    ssmStub.parameterValue = privateKey.export({ type: 'pkcs1', format: 'pem' })
    process.env.GITHUB_APP_CLIENT_ID = 'Iv23example'
    responses.push(
      { status: 200, body: { id: 42 } },
      { status: 201, body: { token: 'ghs_installation' } },
      { status: 204 }
    )

    await handler()

    const [installation, accessToken, dispatch] = requests
    const jwt = installation.authorization.replace('Bearer ', '')
    const [header, payload, signature] = jwt.split('.')
    assert.ok(
      createVerify('RSA-SHA256')
        .update(`${header}.${payload}`)
        .verify(publicKey, signature, 'base64url')
    )
    assert.equal(
      JSON.parse(Buffer.from(payload, 'base64url')).iss,
      'Iv23example'
    )
    assert.equal(
      installation.url,
      'https://api.github.com/repos/example-org/example-infra/installation'
    )
    assert.deepEqual(accessToken, {
      url: 'https://api.github.com/app/installations/42/access_tokens',
      method: 'POST',
      authorization: installation.authorization,
      body: {
        repositories: ['example-infra'],
        permissions: { actions: 'write' }
      }
    })
    assert.equal(dispatch.url, DISPATCH_URL)
    assert.equal(dispatch.authorization, 'Bearer ghs_installation')
  })

  // A rejected invocation is what lets Lambda retry it and the dropped-events
  // alarm fire once the retries run out.
  it('fails when GitHub refuses the dispatch', async () => {
    responses.push({ status: 401, body: { message: 'Bad credentials' } })

    await assert.rejects(handler(), /401.*Bad credentials/)
  })
})
