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
  4 : { message: "InvalidAmount" }
}
    export type ContractEvent = FundedEvent | RefundedEvent | ReleasedEvent;
export type ContractError = { message: string };
