/**
 * Ditado no próprio aparelho, sem OpenAI e sem custo.
 * - No app Android: reconhecimento de voz do Android (ponte FreoApp).
 * - No computador: reconhecimento do Chrome/Edge com processLocally, que proíbe mandar o áudio para fora.
 */

export type DictationState = "preparing" | "listening";
export type Dictation = { stop: () => Promise<string> };
type Handlers = { onText: (text: string) => void; onState: (state: DictationState) => void; onEnd: (error?: string) => void };

type NativeEvent = "ready" | "partial" | "final" | "preparing" | "error" | "end";
type NativeBridge = { listen?: () => void; stopListening?: () => void };
type Recognition = {
  lang: string; continuous: boolean; interimResults: boolean; processLocally: boolean;
  onstart: (() => void) | null; onend: (() => void) | null;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  start: () => void; stop: () => void; abort: () => void;
};
type RecognitionClass = {
  new (): Recognition; prototype: Recognition;
  available?: (options: object) => Promise<string>;
  install?: (options: object) => Promise<boolean>;
};
type VoiceWindow = Window & { FreoApp?: NativeBridge; __freoVoice?: (event: NativeEvent, text: string) => void; SpeechRecognition?: RecognitionClass; webkitSpeechRecognition?: RecognitionClass };

const LOCAL = { langs: ["pt-BR"], processLocally: true };
const STOP_LIMIT_MS = 4000;
export const joinSpeech = (parts: string[]) => parts.map((part) => part.trim()).filter(Boolean).join(" ").replace(/\s+/g, " ");

const ERRORS: Record<string, string> = {
  "not-allowed": "O microfone está bloqueado. Libere no cadeado ao lado do endereço.",
  "audio-capture": "Não encontrei um microfone neste aparelho.",
  "service-not-allowed": "O português ainda não está pronto neste navegador. Tente de novo em instantes.",
  "language-not-supported": "Este navegador não transcreve português no próprio aparelho.",
};

export function startDictation(handlers: Handlers): Dictation {
  const scope = window as unknown as VoiceWindow;
  let text = "";
  let done = false;
  let finish: (value: string) => void = () => undefined;
  const finished = new Promise<string>((resolve) => { finish = resolve; });
  const update = (value: string) => { if (!done) { text = value; handlers.onText(value); } };
  const end = (error?: string) => {
    if (done) return;
    done = true;
    finish(text);
    handlers.onEnd(error);
  };
  const stopWith = (stop: () => void) => () => {
    stop();
    // Se o aparelho não avisar que terminou, fica com o que já ouviu.
    window.setTimeout(() => end(), STOP_LIMIT_MS);
    return finished;
  };

  if (scope.FreoApp) {
    const app = scope.FreoApp;
    if (!app.listen || !app.stopListening) {
      queueMicrotask(() => end("Instale a versão nova do app para falar com a IA."));
      return { stop: () => finished };
    }
    const parts: string[] = [];
    scope.__freoVoice = (event, value) => {
      if (done) return;
      if (event === "ready") handlers.onState("listening");
      else if (event === "preparing") handlers.onState("preparing");
      else if (event === "partial") update(joinSpeech([...parts, value]));
      else if (event === "final") { parts.push(value); update(joinSpeech(parts)); }
      else end(event === "error" ? value : undefined);
    };
    handlers.onState("preparing");
    app.listen();
    return { stop: stopWith(() => app.stopListening?.()) };
  }

  let recognition: Recognition | null = null;
  let cancelled = false;
  void (async () => {
    const Engine = scope.SpeechRecognition ?? scope.webkitSpeechRecognition;
    if (!Engine?.available || !Engine.install || !("processLocally" in Engine.prototype)) {
      return end(/Android|iPhone|iPad/i.test(navigator.userAgent)
        ? "No celular, use o aplicativo Freo Gestão para falar. O navegador do celular não transcreve no próprio aparelho."
        : "Para falar, use o Chrome ou o Edge atualizado no computador.");
    }
    handlers.onState("preparing");
    const status = await Engine.available(LOCAL);
    if (status === "unavailable") return end(ERRORS["language-not-supported"]);
    if (status !== "available" && !(await Engine.install(LOCAL))) return end("Não consegui baixar o português do Chrome. Confira a internet e tente de novo.");
    if (cancelled) return end();

    recognition = new Engine();
    recognition.lang = "pt-BR";
    recognition.processLocally = true;
    recognition.continuous = true;
    recognition.interimResults = true;
    let problem: string | undefined;
    recognition.onstart = () => handlers.onState("listening");
    recognition.onresult = (event) => update(joinSpeech(Array.from(event.results, (result) => result[0]?.transcript ?? "")));
    recognition.onerror = (event) => {
      if (event.error !== "no-speech" && event.error !== "aborted") problem = ERRORS[event.error] ?? `Falha ao ouvir (${event.error}).`;
    };
    recognition.onend = () => end(problem);
    recognition.start();
  })().catch((error) => end(error instanceof Error ? error.message : "Falha ao ouvir."));

  return { stop: stopWith(() => { cancelled = true; if (recognition) recognition.stop(); else end(); }) };
}
