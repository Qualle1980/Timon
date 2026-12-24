/**
 * A cursor that stays still. `cursorBlink: false` alone does not hold: a
 * program turns blinking back on with DECSET 12 or with a blinking cursor shape
 * (DECSCUSR, odd numbers), and xterm obeys.
 */

type Params = (number | number[])[];

type CsiParser = {
  registerCsiHandler(
    id: { prefix?: string; intermediates?: string; final: string },
    callback: (params: Params) => boolean,
  ): unknown;
};

/** A handler answering true takes the sequence from xterm; false leaves it to it. */
export function holdCursorSteady(parser: CsiParser): void {
  parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => params.length === 1 && params[0] === 12);
  parser.registerCsiHandler({ intermediates: ' ', final: 'q' }, (params) => {
    const shape = params[0];
    return typeof shape === 'number' && shape % 2 === 1;
  });
}
