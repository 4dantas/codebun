import { nativeAcpArguments } from "./manifest";
import { NativeAcpAdapter } from "./native-acp";

export class QwenCodeAdapter extends NativeAcpAdapter {
  readonly id = "acp:qwen-code";
  readonly args = nativeAcpArguments[this.id];
}
