// Custom ESM resolve hook that redirects AWS SDK imports to local stub files.

const STUBS = {
  '@aws-sdk/client-ssm': './stub-ssm.mjs'
}

export function resolve(specifier, context, nextResolve) {
  if (specifier in STUBS) {
    return {
      shortCircuit: true,
      url: new URL(STUBS[specifier], import.meta.url).href
    }
  }
  return nextResolve(specifier, context)
}
