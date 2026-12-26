/** 未知异常 → 可读消息(Error 取 message,其余 String 化)。全仓统一写法。 */
export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
