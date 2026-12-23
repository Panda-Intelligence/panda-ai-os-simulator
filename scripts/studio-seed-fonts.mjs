// contract: optional packs only serve native-reader bodies above 40 px, and firmware never opens the stream source.
export function studioSeedFonts(authority) {
  return authority.packs.filter(pack => pack.optional !== true).map(pack => pack.file);
}
