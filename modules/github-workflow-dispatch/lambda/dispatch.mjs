import { createSign } from 'node:crypto'
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm'

const ssm = new SSMClient({})

async function github(method, path, token, body) {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'evaka-github-workflow-dispatch',
      'X-GitHub-Api-Version': '2022-11-28'
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`${method} ${path} failed: ${response.status} ${text}`)
  }
  return text ? JSON.parse(text) : null
}

export async function handler() {
  const { REPOSITORY, WORKFLOW, REF, INPUTS_JSON, CREDENTIAL_SSM_NAME } =
    process.env
  const appClientId = process.env.GITHUB_APP_CLIENT_ID

  const { Parameter } = await ssm.send(
    new GetParameterCommand({ Name: CREDENTIAL_SSM_NAME, WithDecryption: true })
  )

  let token = Parameter.Value
  if (appClientId) {
    const now = Math.floor(Date.now() / 1000)
    const encode = (value) =>
      Buffer.from(JSON.stringify(value)).toString('base64url')
    // iat is set back 60 seconds because GitHub rejects a JWT issued in its
    // future, and its clock can be behind ours.
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 540, iss: appClientId })}`
    const signature = createSign('RSA-SHA256')
      .update(unsigned)
      .sign(Parameter.Value, 'base64url')
    const jwt = `${unsigned}.${signature}`

    const installation = await github(
      'GET',
      `/repos/${REPOSITORY}/installation`,
      jwt
    )
    const access = await github(
      'POST',
      `/app/installations/${installation.id}/access_tokens`,
      jwt,
      {
        repositories: [REPOSITORY.split('/')[1]],
        permissions: { actions: 'write' }
      }
    )
    token = access.token
  }

  const run = await github(
    'POST',
    `/repos/${REPOSITORY}/actions/workflows/${WORKFLOW}/dispatches`,
    token,
    { ref: REF, inputs: JSON.parse(INPUTS_JSON), return_run_details: true }
  )
  console.log(
    `Dispatched ${WORKFLOW} on ${REPOSITORY}@${REF}: ${JSON.stringify(run)}`
  )
}
