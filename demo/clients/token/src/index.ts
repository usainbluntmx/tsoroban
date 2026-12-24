export { Client } from "./client.js";
export * from "./types.js";

export const networks = {
  testnet: {
    networkPassphrase: "Test SDF Network ; September 2015",
    contractId: "CDZYJBQ7GAFG4IQBCOE2GM2ETCL4KUA6FBWY4Z5GHUSZTQIKRXHSYLN2",
  },
} as const;