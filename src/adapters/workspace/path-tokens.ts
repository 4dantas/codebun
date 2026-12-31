class PathTokenizer {
  private readonly tokens: string[] = [];
  private token = "";
  private quote = "";
  private isEscaped = false;

  accept(char: string) {
    if (this.isEscaped) {
      this.token += char;
      this.isEscaped = false;
    } else if (char === "\\" && this.quote !== "'") this.isEscaped = true;
    else if (this.quote) this.acceptQuoted(char);
    else this.acceptUnquoted(char);
  }

  private acceptQuoted(char: string) {
    if (char === this.quote) this.quote = "";
    else this.token += char;
  }

  private acceptUnquoted(char: string) {
    if (char === "'" || char === '"') this.quote = char;
    else if (/\s/.test(char)) this.endToken();
    else this.token += char;
  }

  private endToken() {
    if (this.token) this.tokens.push(this.token);
    this.token = "";
  }

  finish() {
    if (this.isEscaped || this.quote) return [];
    this.endToken();
    return this.tokens;
  }
}

export function pathTokens(text: string): string[] {
  const tokenizer = new PathTokenizer();
  for (const char of text.trim()) tokenizer.accept(char);
  return tokenizer.finish();
}
