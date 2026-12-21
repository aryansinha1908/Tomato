import { parseConfig, type Config } from './config.js';

function load(): Config {
  try {
    return parseConfig(process.env);
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1); // fail at startup, not on the first request
  }
}

export const config = load();
