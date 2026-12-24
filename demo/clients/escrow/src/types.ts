import {Address} from '@stellar/stellar-sdk';

    /**
 * Event: Funded
 */
export interface FundedEvent {
  name: "Funded";
  data: {
    buyer: string;
    amount?: bigint;
  };
}

/**
 * Event: Refunded
 */
export interface RefundedEvent {
  name: "Refunded";
  data: {
    to: string;
    amount?: bigint;
  };
}

/**
 * Event: Released
 */
export interface ReleasedEvent {
  name: "Released";
  data: {
    to: string;
    amount?: bigint;
  };
}

/**
 * Error Enum: ContractError
 */
export const ContractError = {
  1 : { message: "AlreadyFunded" },
  2 : { message: "NotFunded" },
  3 : { message: "AlreadyReleased" },
  4 : { message: "TooEarly" }
}
    export type ContractEvent = FundedEvent | RefundedEvent | ReleasedEvent;
    
// The generator emits the error enum as a value map only; client.ts also uses it as a type.
export type ContractError = { message: string };
