// A UTF-8 event stream can start with this signature even when it spans several reads.
const utf8Bom = [0xef, 0xbb, 0xbf];

const maxPayloadUnits = 64 * 1024;
const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });

// One framer per response carries partial lines across reads.
export class SseFramer {
  // The request snapshot counts frames with at least one data field and a closing blank line.
  sseEvents = 0;
  // Completion after EOF, cancellation or abort depends on having seen a complete terminal frame.
  terminalMarkerSeen = false;
  visibleTextSeen = false;

  private payload: string | null = '';
  private rawBytes = false;

  // SSE permits one separator space before the provider's marker.
  private readonly spacedMarker: string;
  // Some providers omit the separator space in a terminal data line.
  private readonly unspacedMarker: string;
  // The current offset distinguishes complete matches from prefixes and empty lines.
  private lineLength = 0;
  // Only data fields count toward an event, so comments and other fields can be skipped.
  private matchesDataField = true;
  // Each flag rules out a marker spelling as soon as one unit differs.
  private matchesSpacedMarker = true;
  private matchesUnspacedMarker = true;
  // A second data line turns a candidate terminal frame into ordinary multiline data.
  private frameData: 'empty' | 'marker' | 'data' = 'empty';
  // The LF after a CR belongs to the same line ending, including across adjacent reads.
  private previousCR = false;
  // Only the start of a body is eligible for BOM removal. Null closes that check.
  private bomPrefixLength: number | null = 0;

  // Prepare both complete data-line spellings for incremental comparison.
  constructor(
    marker: string,
    private detectVisibleText?: (payload: string | null) => boolean,
  ) {
    this.spacedMarker = `data: ${marker}`;
    this.unspacedMarker = `data:${marker}`;
  }

  stopCheckingText(): void {
    this.detectVisibleText = undefined;
    this.payload = null;
  }

  // A decoder that strips the BOM has already handled the one allowed signature.
  skipBomCheck(): void {
    this.bomPrefixLength = null;
  }

  // Process units that the application consumed through a text decoder.
  consumeText(text: string): void {
    // Use UTF-16 offsets to compare each decoded unit with the marker strings.
    for (let offset = 0; offset < text.length; offset++) {
      // The first decoded unit may be the BOM left by the application's decoder.
      const unit = text.charCodeAt(offset);
      if (this.bomPrefixLength !== null) {
        this.bomPrefixLength = null;
        if (unit === 0xfeff) continue;
      }
      this.consumeUnit(unit);
    }
  }

  // Process the observed portion of a raw stream, including a BOM split across reads.
  consumeBytes(bytes: Uint8Array): void {
    this.rawBytes = true;
    // Each byte can advance either the leading signature or an SSE line.
    for (const byte of bytes) {
      // Retain the previous match length so a false start can be replayed as line data.
      const prefixLength = this.bomPrefixLength;
      if (prefixLength !== null) {
        if (byte === utf8Bom[prefixLength]) {
          this.bomPrefixLength = prefixLength + 1 === utf8Bom.length ? null : prefixLength + 1;
          continue;
        }
        this.bomPrefixLength = null;
        // Previously matched bytes also belong to the line when the signature is incomplete.
        for (const prefixByte of utf8Bom.slice(0, prefixLength)) this.consumeUnit(prefixByte);
      }
      this.consumeUnit(byte);
    }
  }

  // Raw and decoded streams share the same field matching and line-ending rules.
  private consumeUnit(unit: number): void {
    if (unit === 10 && this.previousCR) {
      this.previousCR = false;
      return;
    }
    this.previousCR = unit === 13;
    if (unit === 13 || unit === 10) {
      this.finishLine();
      return;
    }

    // Compare at the current position before advancing to the next unit.
    const offset = this.lineLength++;
    if (offset < 5 && unit !== 'data:'.charCodeAt(offset)) this.matchesDataField = false;
    if (unit !== this.spacedMarker.charCodeAt(offset)) this.matchesSpacedMarker = false;
    if (unit !== this.unspacedMarker.charCodeAt(offset)) this.matchesUnspacedMarker = false;
    if (this.detectVisibleText && this.matchesDataField && offset >= 5 && !(offset === 5 && unit === 32)) {
      this.appendPayload(String.fromCharCode(unit));
    }
  }

  // Classify a finished field or dispatch a data-bearing frame at a blank line.
  private finishLine(): void {
    if (this.lineLength === 0) {
      if (this.frameData !== 'empty') {
        this.sseEvents++;
        this.terminalMarkerSeen ||= this.frameData === 'marker';
        if (this.detectVisibleText && this.frameData === 'data') this.checkVisibleText();
      }
      this.frameData = 'empty';
      if (this.detectVisibleText) this.payload = '';
    } else if (this.matchesDataField && this.lineLength >= 4) {
      // A terminal data line must match the entire marker and be the frame's sole data line.
      const isMarker =
        (this.matchesSpacedMarker && this.lineLength === this.spacedMarker.length) ||
        (this.matchesUnspacedMarker && this.lineLength === this.unspacedMarker.length);
      this.frameData = this.frameData === 'empty' && isMarker ? 'marker' : 'data';
      if (this.detectVisibleText) this.appendPayload('\n');
    }
    this.lineLength = 0;
    this.matchesDataField = true;
    this.matchesSpacedMarker = true;
    this.matchesUnspacedMarker = true;
  }

  private appendPayload(unit: string): void {
    if (this.payload === null) return;
    this.payload = this.payload.length < maxPayloadUnits ? this.payload + unit : null;
  }

  private checkVisibleText(): void {
    let payload = this.payload?.slice(0, -1) ?? null;
    if (payload !== null && this.rawBytes) {
      payload = utf8.decode(Uint8Array.from(payload, (unit) => unit.charCodeAt(0)));
    }
    if (this.detectVisibleText?.(payload)) {
      this.visibleTextSeen = true;
      this.stopCheckingText();
    }
  }
}
