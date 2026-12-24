import {Address} from '@stellar/stellar-sdk';

    /**
 * Event: Mint
 */
export interface MintEvent {
  name: "Mint";
  data: {
    to: string;
    amount?: bigint;
  };
}

/**
 * Event: Transfer
 */
export interface TransferEvent {
  name: "Transfer";
  data: {
    from: string;
    to: string;
    amount?: bigint;
  };
}

/**
 * Error Enum: ContractError
 */
export const ContractError = {
  1 : { message: "InvalidAmount" },
  2 : { message: "InsufficientBalance" }
}
    export type ContractEvent = MintEvent | TransferEvent;
    
// The generator emits the error enum as a value map only; client.ts also uses it as a type.
export type ContractError = { message: string };
