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
  deliveryChannelAddress: "0xb93dd3c9570d60fa8cf316b9cdf8a73430aba7d2",
  enclaveUrl: "https://c9435e03ef71f2c801853297ace62ba35be5dd83-8788s.dstack-pha1-use1.phala.network",
  modelId: "Jaython/Qwen4-35B-A3B-FP8-Uncensored",
  expectedMrtd: ["83baf004a06c83f6371d4d9e19c8bb1ead734ba7696e56d6b52271011394a6f24efecc27af3b5c1da41594dbfa706e97"],
  expectedRtmr0: ["6ffe4a2c12f07eccb857f70f370a5af848a7062905cd95adc43abb1f62c39e330aa3c8aeb8f162656c025f3f527600f1"],
  expectedRtmr1: ["21d36d7a206505748362d8d6621add7d1ffd286f9f0621a9186f78f4cf83d7534453349f8ba88e4855e43c083628c33a"],
  expectedRtmr2: ["d234c5ee806a40c0290470f72eba805ef56d002a03b671b663370d9567a4fde7e0e9b16860a12bf4c5bbafa75f5a85a6"],
  expectedRtmr3: ["eda268e04e95e14fd9078a8cebe8863681d76d902044a8511fbf2c7f94dafbdccd9618f393146b89f56105caa4d4bbfb"],
  streamSupported: false,
};
