export { Client } from "./client.js";
export * from "./types.js";

export const networks = {
  testnet: {
    networkPassphrase: "Test SDF Network ; September 2015",
    contractId: "CBCS7TKWTDCALUFVQQO7JQZYQAUDWPQQ3JXQKBYIRFKUAIO2MGK6UCXC",
  },
} as const;