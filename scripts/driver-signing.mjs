import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

// Never search an existing production installation for a signing key.
export const signingKey = process.env.CONNBASE_SIGNING_KEY
  ? resolve(process.env.CONNBASE_SIGNING_KEY)
  : join(homedir(), '.connbase', 'signing', 'driver.pem');
