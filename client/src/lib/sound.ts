// Short tones for scanning with your eyes on the books. Made in the browser, so
// there's no file to load. Silent where the browser blocks sound.
let context: AudioContext | null = null;

export function playTone(tone: "good" | "ok" | "bad"): void {
  try {
    context ??= new AudioContext();
    void context.resume();
    const notes = tone === "good" ? [660, 990] : tone === "ok" ? [600] : [220, 180];
    notes.forEach((frequency, i) => {
      const start = context!.currentTime + i * 0.12;
      const oscillator = context!.createOscillator();
      const gain = context!.createGain();
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.15, start);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.11);
      oscillator.connect(gain).connect(context!.destination);
      oscillator.start(start);
      oscillator.stop(start + 0.12);
    });
  } catch {}
}
