/** Botun anlık durumu. /healthz çıktısında görünür; "bot neden cevap vermiyor" sorusunun ilk bakılacak yeri. */
export const botStatus = {
  running: false,
  username: null as string | null,
  startedAt: new Date().toISOString(),
  lastUpdateAt: null as string | null,
  lastError: null as string | null,
};
