import { hasErrors, type Diagnostic } from "../diagnostics.js";
import { buildIR, type ContractIR } from "./ir.js";
import { parse } from "./parse.js";
import { validate } from "./validate.js";

export interface CheckOutcome {
  diagnostics: Diagnostic[];
  ir?: ContractIR;
}

export function checkSource(source: string, file: string): CheckOutcome {
  const parsed = parse(source, file);
  const diagnostics: Diagnostic[] = [...parsed.diagnostics];
  if (hasErrors(diagnostics)) {
    return { diagnostics };
  }
  diagnostics.push(...validate(parsed.ast));
  if (hasErrors(diagnostics)) {
    return { diagnostics };
  }
  return { diagnostics, ir: buildIR(parsed.ast) };
}
