import { readFileSync } from 'node:fs';
import type { MlDsaAlg } from '../src/server/ml-dsa.js';

// The published examples in post-quantum-vectors.json: what others' keys and signatures look like, not only our own.

type Hex<K extends string> = Record<K, string>;
export const VECTORS = JSON.parse(readFileSync(new URL('./post-quantum-vectors.json', import.meta.url), 'utf8')) as {
  jose: Record<MlDsaAlg, { jwk: { kid: string; kty: 'AKP'; alg: MlDsaAlg; pub: string }; jws: string }>;
  webauthnEs384: {
    credentialId: string;
    registration: Hex<'challenge' | 'clientDataJSON' | 'attestationObject'>;
    authentication: Hex<'challenge' | 'authenticatorData' | 'clientDataJSON' | 'signature'>;
  };
};
