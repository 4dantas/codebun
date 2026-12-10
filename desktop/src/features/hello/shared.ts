export interface Requests {
  greet: { input: { name: string }; output: { text: string; count: number } };
  count: { input: void; output: number };
  reset: { input: void; output: void };
}

export interface Notices {
  greeted: { name: string; count: number };
}
