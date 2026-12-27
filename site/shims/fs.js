const fail = () => {
  throw new Error("node:fs is not available in the browser build");
};
export const mkdirSync = fail;
export const writeFileSync = fail;
export const readFileSync = fail;
export default { mkdirSync, writeFileSync, readFileSync };
