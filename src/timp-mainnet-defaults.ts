// Canonical Base Mainnet TIMP (Intel TDX + NVIDIA H200) enclave defaults for free-pi-cli.
// Updated automatically via protocol/scripts/apply_mainnet_pins.py after live H200 deployment.

export interface TimpMainnetDefaults {
  /** Flipped to true once the live Base Mainnet H200 enclave is provisioned and pinned. */
  enabled: boolean;
  chainId: number;
  usdcAddress: string;
  deliveryChannelAddress: string;
  enclaveUrl: string;
  modelId: string;
  expectedMrtd: string[];
  expectedRtmr0: string[];
  expectedRtmr1: string[];
  expectedRtmr2: string[];
  expectedRtmr3: string[];
  streamSupported: boolean;
}

export const TIMP_MAINNET_DEFAULTS: TimpMainnetDefaults = {
  enabled: false,
  chainId: 8453,
  usdcAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  deliveryChannelAddress: "0xA54538446Add7a6cCbb62087eA9a433eA712806e",
  enclaveUrl: "https://536e8313ae69369f7a81b091726fb51cc9e44172-8788s.dstack-pha1-use1.phala.network",
  modelId: "Jaython/Qwen4-35B-A3B-FP8-Uncensored",
  expectedMrtd: ["83baf004a06c83f6371d4d9e19c8bb1ead734ba7696e56d6b52271011394a6f24efecc27af3b5c1da41594dbfa706e97"],
  expectedRtmr0: [],
  expectedRtmr1: [],
  expectedRtmr2: [],
  expectedRtmr3: ["756f32f7ab1e2b660a0691621d57126e39ff9704353e212dc527333180756a44cd4f2ef812808cf6164e92a6e447a102"],
  streamSupported: false,
};
