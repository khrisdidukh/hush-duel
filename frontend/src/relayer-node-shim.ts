// Local mode only: @fhevm/mock-utils imports a few helpers from "@zama-fhe/relayer-sdk/node".
// In the browser we hand it the same classes from the relayer SDK web build already loaded in index.html.
const sdk = (window as any).relayerSDK;
export const KmsEIP712 = sdk.KmsEIP712;
export const TKMSPkeKeypair = sdk.TKMSPkeKeypair;
