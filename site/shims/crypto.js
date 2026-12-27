export const createHash = () => {
  throw new Error("node:crypto is not available in the browser build");
};
export default { createHash };
