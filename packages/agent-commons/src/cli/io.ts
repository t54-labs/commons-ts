export interface CliIo {
  stdout(value: string): void;
  stderr(value: string): void;
}
