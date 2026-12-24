import { nativeAcpArguments } from "./manifest";
import { NativeAcpAdapter } from "./native-acp";

export class KimiCodeAdapter extends NativeAcpAdapter {
  readonly id = "acp:kimi-code";
  readonly args = nativeAcpArguments[this.id];
}
