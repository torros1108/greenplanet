const display = "+45 32 33 18 13"
const e164 = display.replace(/ /g, "")

export const receptionPhone = { display, e164, href: `tel:${e164}` } as const
