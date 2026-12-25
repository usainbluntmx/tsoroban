export { Client } from "./client.js";
export * from "./types.js";

export const networks = {
  testnet: {
    networkPassphrase: "Test SDF Network ; September 2015",
    contractId: "CBYOX4XHUEDU5X2GZAZIHLY2LJBG7IMGJGU5PLBI7F4LZIEGU44SQTTC",
  },
} as const;