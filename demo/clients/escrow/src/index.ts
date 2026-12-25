export { Client } from "./client.js";
export * from "./types.js";

export const networks = {
  testnet: {
    networkPassphrase: "Test SDF Network ; September 2015",
    contractId: "CC3A6CT6QDUAMMZKJDKXTYONMIQXF7D4SG4YSKLXYNJ42GPSPON2IMLT",
  },
} as const;