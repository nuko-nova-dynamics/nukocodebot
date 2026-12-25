let decides = true;

export const botDecidesOffTheRecord = (): boolean => decides;

export const setBotDecidesOffTheRecord = (on: boolean): void => {
  decides = on;
};

export const swapBotDecidesOffTheRecord = (on: boolean): (() => void) => {
  const previous = decides;
  setBotDecidesOffTheRecord(on);
  return () => setBotDecidesOffTheRecord(previous);
};
