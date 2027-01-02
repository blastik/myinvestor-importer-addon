import { describe, expect, it } from "vitest";
import { fxRateKey, isForeignTraspaso, transform } from "./transform";
import type { AddonSettings, FondosRow, MovimientosRow } from "./types";

const CONFIG: AddonSettings = {
  accountId: "myinvestor",
  securityMappings: {},
};

function fondosRow(overrides: Partial<FondosRow>): FondosRow {
  return {
    fechaOperacion: "2026-01-06",
    fechaLiquidacion: "2026-01-09",
    numOperacion: "247469778",
    mercado: "FONDOS EXTRANJEROS",
    operacion: "SUSCRIPCION",
    isin: "IE000QAZP7L2",
    nombre: "ISHARES EMERGING MRK IND S EUR",
    titulos: "4.61000000",
    divisa: "EUR",
    precio: "11.6260000",
    importe: "53.71",
    ...overrides,
  };
}

function movRow(overrides: Partial<MovimientosRow>): MovimientosRow {
  return {
    fechaOperacion: "2026-01-06",
    fechaValor: "2026-01-09",
    tipo: "SUSCRIPCION IIC",
    concepto: "ISHARES EMERGING MRK IND S EUR @ 4.61",
    divisa: "EUR",
    importe: "-53,71",
    ...overrides,
  };
}

describe("SUSCRIPCION / REEMBOLSO (matched buy/sell)", () => {
  it("merges a EUR fund SUSCRIPCION into a single BUY, no fxRate, unitPrice derived from real cash", () => {
    const { activities, skipped } = transform([fondosRow({})], [movRow({})], CONFIG);
    expect(skipped).toHaveLength(0);
    expect(activities).toHaveLength(1);
    const [buy] = activities;
    expect(buy.activityType).toBe("BUY");
    expect(buy.symbol).toBe("IE000QAZP7L2");
    expect(buy.quantity).toBe("4.61000000");
    // Wealthfolio ignores fxRate when activity currency == account currency
    // (both EUR here), so unitPrice is derived from the real EUR cash
    // amount / quantity (53.71 / 4.61) rather than MyInvestor's stated
    // "Precio Neto" (11.6260000) — this makes quantity * unitPrice match
    // the actual cash debited exactly, eliminating NAV-rounding drift that
    // would otherwise accumulate into a real account balance mismatch.
    expect(parseFloat(String(buy.unitPrice))).toBeCloseTo(53.71 / 4.61, 6);
    expect(buy.currency).toBe("EUR");
    expect(buy.fxRate).toBeUndefined();
    expect(buy.accountId).toBe("myinvestor");
  });

  it("computes an explicit fxRate for a USD fund so EUR cash settlement is exact", () => {
    const fondos = fondosRow({
      operacion: "SUSCRIPCION",
      isin: "IE00BDZVHT63",
      nombre: "MSCI PACFC EXJAPN IDX P AC USD",
      titulos: "0.85500000",
      divisa: "USD",
      precio: "7.5002000",
      importe: "6.42",
      fechaLiquidacion: "2026-01-05",
    });
    const mov = movRow({
      fechaValor: "2026-01-05",
      concepto: "MSCI PACFC EXJAPN IDX P AC USD @ 0.855",
      importe: "-5,47",
    });
    const { activities } = transform([fondos], [mov], CONFIG);
    expect(activities).toHaveLength(1);
    const [buy] = activities;
    expect(buy.currency).toBe("USD");
    expect(buy.fxRate).toBeDefined();
    // 5.47 EUR / (0.855 * 7.5002 USD) ~= 0.852
    expect(parseFloat(String(buy.fxRate))).toBeCloseTo(5.47 / (0.855 * 7.5002), 3);
  });

  it("merges REEMBOLSO into a single SELL", () => {
    const fondos = fondosRow({ operacion: "REEMBOLSO", titulos: "13.44500000", precio: "8.1113000", importe: "109.05" });
    const mov = movRow({ tipo: "REEMBOLSO IIC", concepto: "ISHARES EMERGING MRK IND S EUR @ 13.445", importe: "+109,05" });
    const { activities } = transform([fondos], [mov], CONFIG);
    expect(activities).toHaveLength(1);
    expect(activities[0].activityType).toBe("SELL");
  });

  it("skips a SUSCRIPCION with no matching cash movement when movimientos was uploaded", () => {
    const fondos = fondosRow({});
    const unrelatedMov = movRow({ concepto: "SOME OTHER FUND @ 99.9" });
    const { activities, skipped } = transform([fondos], [unrelatedMov], CONFIG);
    expect(activities).toHaveLength(0);
    // Both sides are unmatched: the fondos row has no cash counterpart, and
    // the movimientos row has no fund detail — each is flagged independently.
    expect(skipped).toHaveLength(2);
    expect(skipped.find((s) => s.source === "fondos")?.reason).toMatch(/no matching cash movement/i);
    expect(skipped.find((s) => s.source === "movimientos")?.reason).toMatch(/no matching fund detail/i);
  });

  it("matches by fund name (still deriving the exact EUR price) when Concepto carries no share count at all", () => {
    // The "Cuenta > Corriente > Movimientos" screen (see parseMovimientos in
    // parseFiles.ts) never embeds a share count in Concepto — so
    // conceptShares() can never resolve a match on shares for this dataset.
    // findCashMatch() falls back to matching by fund name instead (still
    // scoped to the same tipo+date), so the join — and the exact
    // cash-derived unitPrice — still succeeds.
    const fondos = fondosRow({});
    const shareLessMov = movRow({ concepto: "ISHARES EMERGING MRK IND S EUR" }); // no "@ <shares>"
    const { activities, skipped } = transform([fondos], [shareLessMov], CONFIG);
    expect(skipped).toHaveLength(0);
    expect(activities).toHaveLength(1);
    const [buy] = activities;
    expect(buy.activityType).toBe("BUY");
    expect(buy.fxRate).toBeUndefined();
    // Derived from the real cash debit (53.71 / 4.61), not MyInvestor's
    // stated "Precio Neto" (11.6260000) — matching by name still gets the
    // full precision benefit of the join.
    expect(parseFloat(String(buy.unitPrice))).toBeCloseTo(53.71 / 4.61, 6);
  });

  it("still skips (doesn't guess) when Concepto has no share count AND no fund-name overlap either", () => {
    const fondos = fondosRow({});
    const unrelatedMov = movRow({ concepto: "SOME COMPLETELY UNRELATED FUND" }); // no "@ <shares>", no shared words
    const { activities, skipped } = transform([fondos], [unrelatedMov], CONFIG);
    expect(activities).toHaveLength(0);
    expect(skipped).toHaveLength(2);
    expect(skipped.find((s) => s.source === "fondos")?.reason).toMatch(/no matching cash movement/i);
    expect(skipped.find((s) => s.source === "movimientos")?.reason).toMatch(/no matching fund detail/i);
  });

  it("falls back to native-currency booking when only the fondos file is uploaded", () => {
    const { activities, skipped } = transform([fondosRow({})], [], CONFIG);
    expect(skipped).toHaveLength(0);
    expect(activities).toHaveLength(1);
    expect(activities[0].fxRate).toBeUndefined();
    // No real cash amount to derive from — MyInvestor's own stated price is
    // the best available.
    expect(activities[0].unitPrice).toBe("11.6260000");
  });

  it("EUR BUY cash impact (quantity * unitPrice) reconciles exactly to the real EUR debit despite NAV-rounding in the stated price", () => {
    const fondos = fondosRow({ titulos: "4.61000000", precio: "11.6260000" }); // 4.61 * 11.626 = 53.60986, not 53.71
    const mov = movRow({ importe: "-53,71" });
    const { activities } = transform([fondos], [mov], CONFIG);
    const [buy] = activities;
    const cashImpact = parseFloat(String(buy.quantity)) * parseFloat(String(buy.unitPrice));
    expect(cashImpact).toBeCloseTo(53.71, 6);
  });

  it("skips an unmatched SUSCRIPCION IIC cash row when only movimientos was uploaded", () => {
    const { activities, skipped } = transform([], [movRow({})], CONFIG);
    expect(activities).toHaveLength(0);
    expect(skipped).toHaveLength(1);
    expect(skipped[0].reason).toMatch(/no matching fund detail/i);
  });
});

describe("movimientos [ref:...] tags are content-based", () => {
  const deposit = movRow({ tipo: "TRANSFERENCIA SEPA", concepto: "Monthly savings", importe: "+50,00", fechaValor: "2026-01-06" });
  const fee = movRow({ tipo: "COMISION CUSTODIA MYINVESTOR", concepto: "EFECTIVO-EUR @ 0", importe: "-2,48" });

  const refFor = (rows: MovimientosRow[], concepto: string) =>
    transform([], rows, CONFIG).activities.find((a) => a.comment?.startsWith(concepto))?.comment?.match(/\[ref:(.+)\]$/)?.[1];

  it("gives a row the same ref regardless of its position or what other rows were uploaded", () => {
    // Refs used to be the row's index in the uploaded file(s), so
    // re-importing with a different file set renamed every cash activity and
    // Wealthfolio imported all of them a second time.
    const alone = refFor([deposit], "Monthly savings");
    const afterOthers = refFor([fee, movRow({ tipo: "LIQUIDAC. INTERESES", concepto: "PERIODO", importe: "+0,02" }), deposit], "Monthly savings");
    expect(alone).toBeDefined();
    expect(afterOthers).toBe(alone);
  });

  it("still gives identical same-day rows distinct refs", () => {
    const { activities } = transform([], [deposit, { ...deposit }], CONFIG);
    expect(activities).toHaveLength(2);
    expect(activities[0].comment).not.toBe(activities[1].comment);
  });
});

describe("fund-name fallback rejects implausible cash amounts", () => {
  it("doesn't pair a trade with a different fund's cash row just because the names share generic words", () => {
    // The trade's own cash row is missing (e.g. the movimientos export ends
    // partway through the day); another fund's debit on the same date shares
    // "INDEX"/"P"/"ACC"/"EUR" but is nowhere near shares × price.
    const fondos = fondosRow({
      fechaLiquidacion: "2026-03-04",
      nombre: "SAMPLE WORLD INDEX P ACC EUR",
      titulos: "5.00000000",
      precio: "10.0000000",
      importe: "50.00",
    });
    const wrongFund = movRow({ fechaValor: "2026-03-04", concepto: "OTHER REGION INDEX P ACC EUR", importe: "-12,00" });
    const { activities, skipped } = transform([fondos], [wrongFund], CONFIG);
    expect(activities.filter((a) => a.activityType === "BUY")).toHaveLength(0);
    expect(skipped.some((s) => s.reason.includes("No matching cash movement"))).toBe(true);
  });

  it("still matches by name when the amount is consistent with shares × price", () => {
    const fondos = fondosRow({ fechaLiquidacion: "2026-03-04", nombre: "SAMPLE WORLD INDEX P ACC EUR", titulos: "5.00000000", precio: "10.0000000" });
    const own = movRow({ fechaValor: "2026-03-04", concepto: "SAMPLE WORLD INDEX P ACC EUR", importe: "-50,01" });
    const { activities } = transform([fondos], [own], CONFIG);
    expect(activities.filter((a) => a.activityType === "BUY")).toHaveLength(1);
  });
});

describe("fund switches (traspasos) that can't be conversions fall back to BUY/SELL", () => {
  // Every case here is a lone leg (or, below, a pair whose leaving fund this
  // import doesn't show as held), so it can't be a conversion and keeps the
  // pre-conversion BUY/SELL model. BUY/SELL never touch net_contribution.
  it("SUSCR.POR TRASPASO I becomes BUY with zero fee", () => {
    const fondos = fondosRow({ operacion: "SUSCR.POR TRASPASO I" });
    const { activities, skipped } = transform([fondos], [], CONFIG);
    expect(skipped).toHaveLength(0);
    expect(activities).toHaveLength(1);
    expect(activities[0].activityType).toBe("BUY");
    expect(activities[0].fee).toBe("0");
  });

  it("REEMB.POR TRASPASO I becomes SELL", () => {
    const fondos = fondosRow({ operacion: "REEMB.POR TRASPASO I" });
    const { activities } = transform([fondos], [], CONFIG);
    expect(activities[0].activityType).toBe("SELL");
  });

  it("values a switch leg at the broker's importe, not titulos × precio, when the two disagree", () => {
    // importe is what actually moved between funds; using titulos × precio
    // left a switch history no longer netting to zero (phantom cash).
    const fondos = fondosRow({ operacion: "SUSCR.POR TRASPASO I", titulos: "5.00000000", precio: "10.0000000", importe: "45.00" });
    const [buy] = transform([fondos], [], CONFIG).activities;
    expect(buy.quantity).toBe("5.00000000");
    expect(parseFloat(String(buy.unitPrice)) * 5).toBeCloseTo(45, 9);
  });

  it("falls back to precio for a switch leg with no usable importe", () => {
    const fondos = fondosRow({ operacion: "REEMB.POR TRASPASO I", precio: "11.6260000", importe: "" });
    const [sell] = transform([fondos], [], CONFIG).activities;
    expect(sell.unitPrice).toBe("11.6260000");
  });

  it("demotes a balanced ALTA/BAJA pair to BUY/SELL when the leaving fund isn't held in this import", () => {
    const alta = fondosRow({ operacion: "ALTA IIC SWITCH", numOperacion: "1" });
    const baja = fondosRow({ operacion: "BAJA IIC SWITCH", numOperacion: "2", isin: "IE00OTHER0001" });
    const { activities, conversionWarnings, conversionBatches } = transform([alta, baja], [], CONFIG);
    expect(activities.map((a) => a.activityType).sort()).toEqual(["BUY", "SELL"]);
    expect(conversionBatches).toHaveLength(0);
    expect(conversionWarnings).toHaveLength(2);
    expect(conversionWarnings[0].reason).toMatch(/holds only 0 units/);
  });

  it("warns that a lone switch leg was imported as BUY/SELL", () => {
    const { conversionWarnings } = transform([fondosRow({ operacion: "SUSCR.POR TRASPASO I" })], [], CONFIG);
    expect(conversionWarnings).toHaveLength(1);
    expect(conversionWarnings[0].reason).toMatch(/no opposite switch leg/);
  });

  it("does NOT try to match traspaso/switch rows against movimientos", () => {
    const fondos = fondosRow({ operacion: "SUSCR.POR TRASPASO I" });
    // Even with an unrelated movimientos row present, this must not be skipped.
    const { activities, skipped } = transform([fondos], [movRow({ concepto: "UNRELATED @ 1" })], CONFIG);
    expect(activities).toHaveLength(1);
    expect(skipped).toHaveLength(1); // the unrelated movimientos row itself is unmatched
    expect(skipped[0].source).toBe("movimientos");
  });

  it("EUR switches need no fxRate lookup and never produce a warning", () => {
    const fondos = fondosRow({ operacion: "ALTA IIC SWITCH", divisa: "EUR" });
    const { activities, fxRateWarnings } = transform([fondos], [], CONFIG);
    expect(activities[0].fxRate).toBeUndefined();
    expect(fxRateWarnings).toHaveLength(0);
  });

  it("applies a resolved historical fxRate to a non-EUR ALTA IIC SWITCH (incoming leg)", () => {
    const fondos = fondosRow({
      operacion: "ALTA IIC SWITCH",
      divisa: "USD",
      fechaOperacion: "2026-03-08",
      fechaLiquidacion: "2026-03-10",
    });
    const fxRates = { [fxRateKey("USD", "2026-03-10")]: 0.9 };
    const { activities, fxRateWarnings } = transform([fondos], [], CONFIG, [], [], fxRates);
    expect(activities).toHaveLength(1);
    expect(activities[0].currency).toBe("USD");
    expect(activities[0].fxRate).toBe("0.9");
    // unitPrice/quantity stay native (unitPrice from importe, see
    // traspasoUnitPrice) — only the fxRate is added.
    expect(parseFloat(String(activities[0].unitPrice))).toBeCloseTo(53.71 / 4.61, 9);
    expect(fxRateWarnings).toHaveLength(0);
  });

  it("applies a resolved historical fxRate to a non-EUR BAJA IIC SWITCH (outgoing leg)", () => {
    const fondos = fondosRow({
      operacion: "BAJA IIC SWITCH",
      divisa: "USD",
      fechaOperacion: "2026-03-09",
      fechaLiquidacion: "2026-03-11",
    });
    const fxRates = { [fxRateKey("USD", "2026-03-11")]: 0.91 };
    const { activities } = transform([fondos], [], CONFIG, [], [], fxRates);
    expect(activities[0].activityType).toBe("SELL");
    expect(activities[0].fxRate).toBe("0.91");
  });

  it("falls back to native-currency booking and warns when no fxRate was resolved for a non-EUR switch", () => {
    const fondos = fondosRow({
      operacion: "SUSCR.POR TRASPASO I",
      divisa: "USD",
      fechaOperacion: "2026-03-10",
      fechaLiquidacion: "2026-03-12",
    });
    // No matching entry in fxRates at all — e.g. the host lookup failed or had no data for this date.
    const { activities, fxRateWarnings } = transform([fondos], [], CONFIG, [], [], {});
    expect(activities).toHaveLength(1);
    expect(activities[0].fxRate).toBeUndefined();
    expect(parseFloat(String(activities[0].unitPrice))).toBeCloseTo(53.71 / 4.61, 9);
    expect(fxRateWarnings).toHaveLength(1);
    expect(fxRateWarnings[0].reason).toMatch(/no historical usd→eur exchange rate/i);
    // The reason names the settlement date actually looked up, not the order date.
    expect(fxRateWarnings[0].reason).toContain("2026-03-12");
  });

  it("ignores a non-positive or non-finite resolved rate the same as a missing one", () => {
    const fondos = fondosRow({
      operacion: "ALTA IIC SWITCH",
      divisa: "USD",
      fechaOperacion: "2026-03-11",
      fechaLiquidacion: "2026-03-13",
    });
    for (const badRate of [0, -1, NaN]) {
      const { activities, fxRateWarnings } = transform(
        [fondos],
        [],
        CONFIG,
        [],
        [],
        { [fxRateKey("USD", "2026-03-13")]: badRate },
      );
      expect(activities[0].fxRate).toBeUndefined();
      expect(fxRateWarnings).toHaveLength(1);
    }
  });
});

describe("isForeignTraspaso", () => {
  it("is true only for a non-EUR traspaso/switch operation", () => {
    expect(isForeignTraspaso(fondosRow({ operacion: "ALTA IIC SWITCH", divisa: "USD" }))).toBe(true);
    expect(isForeignTraspaso(fondosRow({ operacion: "BAJA IIC SWITCH", divisa: "USD" }))).toBe(true);
    expect(isForeignTraspaso(fondosRow({ operacion: "SUSCR.POR TRASPASO I", divisa: "USD" }))).toBe(true);
    expect(isForeignTraspaso(fondosRow({ operacion: "REEMB.POR TRASPASO I", divisa: "USD" }))).toBe(true);
    // EUR switch — no fx lookup needed.
    expect(isForeignTraspaso(fondosRow({ operacion: "ALTA IIC SWITCH", divisa: "EUR" }))).toBe(false);
    // Non-EUR but not a traspaso — SUSCRIPCION/REEMBOLSO derive fxRate from movimientos instead.
    expect(isForeignTraspaso(fondosRow({ operacion: "SUSCRIPCION", divisa: "USD" }))).toBe(false);
  });
});

describe("cash-only movimientos rows", () => {
  it("maps custody/management fees and VAT to FEE", () => {
    for (const tipo of ["COMISION CUSTODIA MYINVESTOR", "COMISIONES CUSTODIA", "COMISION GESTION CARTERA OF", "IVA SOBRE COMISIONES"]) {
      const { activities } = transform([], [movRow({ tipo, importe: "-2,48" })], CONFIG);
      expect(activities[0].activityType).toBe("FEE");
    }
  });

  it("maps positive INTERESES S/F to INTEREST", () => {
    const { activities } = transform([], [movRow({ tipo: "INTERESES S/F", importe: "+82,00" })], CONFIG);
    expect(activities[0].activityType).toBe("INTEREST");
  });

  it("maps negative INTERESES S/F to FEE with REVERSAL subtype", () => {
    const { activities } = transform([], [movRow({ tipo: "INTERESES S/F", importe: "-82,00" })], CONFIG);
    expect(activities[0].activityType).toBe("FEE");
    expect(activities[0].subtype).toBe("REVERSAL");
  });

  it("maps negative RETE.LIQUIDA to TAX", () => {
    const { activities } = transform([], [movRow({ tipo: "RETE.LIQUIDA", importe: "-82,00" })], CONFIG);
    expect(activities[0].activityType).toBe("TAX");
  });

  it("maps positive RETE.LIQUIDA to CREDIT with REFUND subtype", () => {
    const { activities } = transform([], [movRow({ tipo: "RETE.LIQUIDA", importe: "+82,00" })], CONFIG);
    expect(activities[0].activityType).toBe("CREDIT");
    expect(activities[0].subtype).toBe("REFUND");
  });

  it("maps ABONO PROMOCION to CREDIT with BONUS subtype", () => {
    const { activities } = transform([], [movRow({ tipo: "ABONO PROMOCION", importe: "+0,07" })], CONFIG);
    expect(activities[0].activityType).toBe("CREDIT");
    expect(activities[0].subtype).toBe("BONUS");
  });

  it("maps positive TRANSFERENCIA SEPA/INMEDIATA to DEPOSIT", () => {
    const { activities } = transform([], [movRow({ tipo: "TRANSFERENCIA SEPA", importe: "+50,00" })], CONFIG);
    expect(activities[0].activityType).toBe("DEPOSIT");
  });

  it("maps negative TRANSF INMEDIATA EMITIDA to WITHDRAWAL", () => {
    const { activities } = transform([], [movRow({ tipo: "TRANSF INMEDIATA EMITIDA", importe: "-17,81" })], CONFIG);
    expect(activities[0].activityType).toBe("WITHDRAWAL");
  });

  it("maps BIZUM ENVIADO and COMPRA COMERCIO O/L to WITHDRAWAL, BIZUM RECIBIDO to DEPOSIT", () => {
    const sent = transform([], [movRow({ tipo: "BIZUM ENVIADO", importe: "-9,79", concepto: "Triccount" })], CONFIG);
    expect(sent.activities[0].activityType).toBe("WITHDRAWAL");
    const received = transform([], [movRow({ tipo: "BIZUM RECIBIDO", importe: "+21,00", concepto: "Sin concepto" })], CONFIG);
    expect(received.activities[0].activityType).toBe("DEPOSIT");
    const card = transform([], [movRow({ tipo: "COMPRA COMERCIO O/L", importe: "-3,50", concepto: "DALI" })], CONFIG);
    expect(card.activities[0].activityType).toBe("WITHDRAWAL");
  });

  it("maps ABONO POR TRASPASO to DEPOSIT and CARGO POR TRASPASO to WITHDRAWAL (untracked cartera indexada)", () => {
    const abono = transform([], [movRow({ tipo: "ABONO POR TRASPASO", importe: "+2,41", concepto: "Aportacion a mi cartera" })], CONFIG);
    expect(abono.activities[0].activityType).toBe("DEPOSIT");
    const cargo = transform([], [movRow({ tipo: "CARGO POR TRASPASO", importe: "-1,90", concepto: "Reembolso cartera indexada" })], CONFIG);
    expect(cargo.activities[0].activityType).toBe("WITHDRAWAL");
  });

  it("skips APERTURA as informational", () => {
    const { activities, skipped } = transform([], [movRow({ tipo: "APERTURA", importe: "+0,00", concepto: "" })], CONFIG);
    expect(activities).toHaveLength(0);
    expect(skipped).toHaveLength(1);
    expect(skipped[0].reason).toMatch(/no cash effect/i);
  });

  it("skips unknown movimientos types", () => {
    const { activities, skipped } = transform([], [movRow({ tipo: "SOMETHING NEW", importe: "+1,00" })], CONFIG);
    expect(activities).toHaveLength(0);
    expect(skipped[0].reason).toMatch(/unknown movimientos type/i);
  });
});

describe("Inversis movimientos labels", () => {
  it("maps COMPRA RV CONTADO SF to BUY using concept name/quantity", () => {
    const { activities } = transform(
      [],
      [movRow({ tipo: "COMPRA RV CONTADO SF", concepto: "SAP AG @ 20", importe: "-2.642,00" })],
      CONFIG,
    );
    expect(activities).toHaveLength(1);
    expect(activities[0].activityType).toBe("BUY");
    expect(activities[0].symbol).toBe("SAP AG");
    expect(activities[0].quantity).toBe("20");
    expect(parseFloat(String(activities[0].unitPrice))).toBeCloseTo(2642 / 20, 6);
  });

  it("maps COMPRA RV CONTADO (no SF suffix) to BUY the same way", () => {
    const { activities } = transform(
      [],
      [movRow({ tipo: "COMPRA RV CONTADO", concepto: "MARVELL TECHNOLOGY INC @ 10", importe: "-1.490,14" })],
      CONFIG,
    );
    expect(activities).toHaveLength(1);
    expect(activities[0].activityType).toBe("BUY");
    expect(activities[0].symbol).toBe("MARVELL TECHNOLOGY INC");
    expect(activities[0].quantity).toBe("10");
  });

  it("maps VENTA DE VALORES to SELL using concept name/quantity", () => {
    const { activities } = transform(
      [],
      [movRow({ tipo: "VENTA DE VALORES", concepto: "WESTERN DIGITAL @ 49", importe: "+13.041,48" })],
      CONFIG,
    );
    expect(activities).toHaveLength(1);
    expect(activities[0].activityType).toBe("SELL");
    expect(activities[0].symbol).toBe("WESTERN DIGITAL");
    expect(activities[0].quantity).toBe("49");
    expect(parseFloat(String(activities[0].unitPrice))).toBeCloseTo(13041.48 / 49, 6);
  });

  it("maps COMPRA RF VCTO and AMORTIZACION RF to BUY/SELL bonds", () => {
    const buy = transform(
      [],
      [movRow({ tipo: "COMPRA RF VCTO", concepto: "SGLT  100726 @ 51", importe: "-50.044,10" })],
      CONFIG,
    );
    expect(buy.activities[0].activityType).toBe("BUY");
    expect(buy.activities[0].instrumentType).toBe("BOND");

    const sell = transform(
      [],
      [movRow({ tipo: "AMORTIZACION RF", concepto: "SGLT  100726 @ 51", importe: "+51.000,00" })],
      CONFIG,
    );
    expect(sell.activities[0].activityType).toBe("SELL");
    expect(sell.activities[0].instrumentType).toBe("BOND");
  });

  it("maps positive ABONO DE DIVIDENDO to DIVIDEND", () => {
    const { activities } = transform(
      [],
      [movRow({ tipo: "ABONO DE DIVIDENDO", concepto: "MICRON TECHNOLOGY @ 11", importe: "+0,98" })],
      CONFIG,
    );
    expect(activities).toHaveLength(1);
    expect(activities[0].activityType).toBe("DIVIDEND");
    expect(activities[0].symbol).toBe("MICRON TECHNOLOGY");
  });

  it("skips a positive ABONO DE DIVIDENDO whose concept has no parseable instrument/quantity", () => {
    const { activities, skipped } = transform(
      [],
      [movRow({ tipo: "ABONO DE DIVIDENDO", concepto: "DIVIDENDO CUENTA", importe: "+0,98" })],
      CONFIG,
    );
    expect(activities).toHaveLength(0);
    expect(skipped).toHaveLength(1);
    expect(skipped[0].reason).toMatch(/could not extract instrument name\/quantity/i);
  });

  it("maps negative ABONO DE DIVIDENDO (anulacion) to FEE/REVERSAL to keep cash exact without inflating net_contribution", () => {
    const { activities } = transform(
      [],
      [movRow({ tipo: "ABONO DE DIVIDENDO", concepto: "ANUL. NOVO NORD BR/RG-B @ 32", importe: "-14,51" })],
      CONFIG,
    );
    expect(activities).toHaveLength(1);
    expect(activities[0].activityType).toBe("FEE");
    expect(activities[0].subtype).toBe("REVERSAL");
  });
});

describe("ordering", () => {
  it("assigns increasing lineNumber and unique timestamps for same-day activities", () => {
    const rows = [
      movRow({ tipo: "COMISION CUSTODIA MYINVESTOR", importe: "-1,00" }),
      movRow({ tipo: "LIQUIDAC. INTERESES", importe: "+0,01" }),
    ];
    const { activities } = transform([], rows, CONFIG);
    expect(activities).toHaveLength(2);
    expect(activities[0].lineNumber).toBe(1);
    expect(activities[1].lineNumber).toBe(2);
    expect(activities[0].date).not.toBe(activities[1].date);
  });
});

describe("Wealthfolio idempotency-key collisions", () => {
  // Wealthfolio's idempotency key hashes account+type+DATE-ONLY (time is
  // discarded)+asset+quantity+unitPrice+amount+fee+currency+description.
  // Same-day switch batches routinely split one traspaso into several
  // fragments landing on the exact same fund at the exact same NAV — two
  // fragments can have byte-identical quantity+price+comment on the same
  // day, which would silently collapse into a single activity without a
  // per-row disambiguating tag in the comment.
  it("gives two same-day/same-quantity/same-price BUY switch fragments distinct comments", () => {
    const fragA = fondosRow({
      operacion: "ALTA IIC SWITCH",
      numOperacion: "111",
      titulos: "3.23000000",
      precio: "10.4800000",
    });
    const fragB = fondosRow({
      operacion: "ALTA IIC SWITCH",
      numOperacion: "112",
      titulos: "3.23000000",
      precio: "10.4800000",
    });
    const { activities } = transform([fragA, fragB], [], CONFIG);
    expect(activities).toHaveLength(2);
    expect(activities[0].comment).not.toBe(activities[1].comment);
    expect(activities[0].comment).toContain("111");
    expect(activities[1].comment).toContain("112");
  });

  it("gives two same-day/same-amount DEPOSITs distinct comments", () => {
    const rows = [
      movRow({ tipo: "TRANSFERENCIA SEPA", concepto: "Paula", importe: "+50,00" }),
      movRow({ tipo: "TRANSFERENCIA SEPA", concepto: "Paula", importe: "+50,00" }),
    ];
    const { activities } = transform([], rows, CONFIG);
    expect(activities).toHaveLength(2);
    expect(activities[0].comment).not.toBe(activities[1].comment);
  });
});

describe("cross-addon transfer dedup", () => {
  it("skips a TRANSFERENCIA SEPA DEPOSIT that matches an existing cross-account TRANSFER_IN", () => {
    const row = movRow({ tipo: "TRANSFERENCIA SEPA", concepto: "From Trade Republic", importe: "+300,00" });
    const { activities, duplicates } = transform([], [row], CONFIG, [
      { date: "2026-01-06", amount: 300 },
    ]);
    expect(activities).toHaveLength(0);
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0].reason).toMatch(/existing TRANSFER_IN/i);
  });

  it("still imports as DEPOSIT when no matching TRANSFER_IN exists", () => {
    const row = movRow({ tipo: "TRANSFERENCIA SEPA", importe: "+300,00" });
    const { activities } = transform([], [row], CONFIG, [{ date: "2026-01-06", amount: 999 }]);
    expect(activities).toHaveLength(1);
    expect(activities[0].activityType).toBe("DEPOSIT");
  });

  it("does not dedup a WITHDRAWAL against an existing TRANSFER_IN", () => {
    const row = movRow({ tipo: "TRANSFERENCIA SEPA", importe: "-300,00" });
    const { activities } = transform([], [row], CONFIG, [{ date: "2026-01-06", amount: 300 }]);
    expect(activities).toHaveLength(1);
    expect(activities[0].activityType).toBe("WITHDRAWAL");
  });

  it("does not dedup ABONO POR TRASPASO against an existing TRANSFER_IN (internal cartera indexada flow, not a bank transfer)", () => {
    const row = movRow({ tipo: "ABONO POR TRASPASO", importe: "+2,41", concepto: "Aportacion a mi cartera" });
    const { activities } = transform([], [row], CONFIG, [{ date: "2026-01-06", amount: 2.41 }]);
    expect(activities).toHaveLength(1);
    expect(activities[0].activityType).toBe("DEPOSIT");
  });

  it("flags an already-imported DEPOSIT as a real duplicate once a matching TRANSFER_IN shows up later", () => {
    // Reproduces the retroactive case: this DEPOSIT was created by an
    // earlier import, before the other addon's TRANSFER_IN existed to dedup
    // against. Re-importing the same movimientos history today should now
    // catch it, since both sides currently exist.
    const row = movRow({ tipo: "TRANSFERENCIA SEPA", concepto: "Paula", importe: "+100,00" });
    const { activities, duplicates } = transform(
      [],
      [row],
      CONFIG,
      [{ id: "transfer-1", date: "2026-01-06", amount: 100 }],
      [{ id: "deposit-1", date: "2026-01-06", amount: 100 }],
    );
    expect(activities).toHaveLength(0);
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0].reason).toMatch(/real duplicate/i);
    expect(duplicates[0].reason).toContain("transfer-1");
    expect(duplicates[0].reason).toContain("deposit-1");
  });

  it("still just skips (no 'real duplicate' warning) when no matching DEPOSIT already exists", () => {
    const row = movRow({ tipo: "TRANSFERENCIA SEPA", importe: "+100,00" });
    const { duplicates } = transform(
      [],
      [row],
      CONFIG,
      [{ id: "transfer-1", date: "2026-01-06", amount: 100 }],
      [{ id: "deposit-1", date: "2026-01-06", amount: 999 }],
    );
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0].reason).not.toMatch(/real duplicate/i);
  });
});

describe("fund switches (traspasos) as conversions", () => {
  // A held position in the leaving fund: a matched SUSCRIPCION of 10 units.
  const seed = [
    fondosRow({ numOperacion: "100", isin: "IE00AAAAAAA1", nombre: "FUND A EUR", titulos: "10.00000000", precio: "10.0000000", importe: "100.00", fechaOperacion: "2026-01-02", fechaLiquidacion: "2026-01-05" }),
  ];
  const seedCash = [movRow({ fechaValor: "2026-01-05", concepto: "FUND A EUR @ 10", importe: "-100,00" })];

  it("turns a balanced 1:1 EUR switch into one CONVERSION_OUT/IN pair dated on the arrival day", () => {
    const baja = fondosRow({ numOperacion: "200", operacion: "REEMB.POR TRASPASO I", isin: "IE00AAAAAAA1", nombre: "FUND A EUR", titulos: "10.00000000", precio: "12.0000000", importe: "120.00", fechaOperacion: "2026-03-02", fechaLiquidacion: "2026-03-04" });
    const alta = fondosRow({ numOperacion: "201", operacion: "SUSCR.POR TRASPASO I", isin: "IE00BBBBBBB2", nombre: "FUND B EUR", titulos: "6.00000000", precio: "20.0000000", importe: "120.00", fechaOperacion: "2026-03-05", fechaLiquidacion: "2026-03-09" });
    const { activities, conversionWarnings, conversionBatches } = transform([...seed, baja, alta], seedCash, CONFIG);
    expect(conversionWarnings).toHaveLength(0);
    const conv = activities.filter((a) => a.activityType === "ADJUSTMENT");
    expect(conv).toHaveLength(2);
    const [out, inn] = conv;
    expect(out.subtype).toBe("CONVERSION_OUT");
    expect(inn.subtype).toBe("CONVERSION_IN");
    expect(out.symbol).toBe("IE00AAAAAAA1");
    expect(inn.symbol).toBe("IE00BBBBBBB2");
    expect(out.quantity).toBe("10");
    expect(inn.quantity).toBe("6");
    expect(out.sourceGroupId).toBe("myinvestor:c200>201");
    expect(inn.sourceGroupId).toBe(out.sourceGroupId);
    expect(String(out.date).slice(0, 10)).toBe("2026-03-05");
    expect(String(inn.date).slice(0, 10)).toBe("2026-03-05");
    for (const a of conv) {
      expect(a.unitPrice).toBeUndefined();
      expect(a.amount).toBeUndefined();
      expect(a.fee).toBeUndefined();
      expect(a.fxRate).toBeUndefined();
      expect(a.comment).toMatch(/\[ref:c200>201\]$/);
    }
    // No BUY/SELL for the switch legs themselves.
    expect(activities.filter((a) => a.comment?.includes("traspaso") && a.activityType !== "ADJUSTMENT")).toHaveLength(0);
    expect(conversionBatches).toEqual([
      { id: "c200>201", refs: ["c200>201"], legNumOps: ["200", "201"], lineNumbers: [2, 3] },
    ]);
  });

  it("chains a later switch out of a fund that only arrived through an earlier conversion", () => {
    const legs = [
      fondosRow({ numOperacion: "200", operacion: "BAJA IIC SWITCH", isin: "IE00AAAAAAA1", titulos: "10.00000000", importe: "120.00", fechaOperacion: "2026-03-02" }),
      fondosRow({ numOperacion: "201", operacion: "ALTA IIC SWITCH", isin: "IE00BBBBBBB2", titulos: "6.00000000", importe: "120.00", fechaOperacion: "2026-03-03" }),
      fondosRow({ numOperacion: "300", operacion: "BAJA IIC SWITCH", isin: "IE00BBBBBBB2", titulos: "6.00000000", importe: "130.00", fechaOperacion: "2026-05-02" }),
      fondosRow({ numOperacion: "301", operacion: "ALTA IIC SWITCH", isin: "IE00CCCCCCC3", titulos: "13.00000000", importe: "130.00", fechaOperacion: "2026-05-03" }),
    ];
    const { conversionWarnings, conversionBatches } = transform([...seed, ...legs], seedCash, CONFIG);
    expect(conversionWarnings).toHaveLength(0);
    expect(conversionBatches.map((b) => b.id)).toEqual(["c200>201", "c300>301"]);
  });

  it("demotes the whole batch (and only that batch) when its leaving units exceed what is held", () => {
    const legs = [
      // 12 units leave, only 10 are held.
      fondosRow({ numOperacion: "200", operacion: "BAJA IIC SWITCH", isin: "IE00AAAAAAA1", titulos: "12.00000000", importe: "120.00", fechaOperacion: "2026-03-02" }),
      fondosRow({ numOperacion: "201", operacion: "ALTA IIC SWITCH", isin: "IE00BBBBBBB2", titulos: "6.00000000", importe: "120.00", fechaOperacion: "2026-03-03" }),
      // Then the arriving fund is switched on: it still holds 6 units via the
      // demoted BUY, so this batch stays a conversion.
      fondosRow({ numOperacion: "300", operacion: "BAJA IIC SWITCH", isin: "IE00BBBBBBB2", titulos: "6.00000000", importe: "130.00", fechaOperacion: "2026-05-02" }),
      fondosRow({ numOperacion: "301", operacion: "ALTA IIC SWITCH", isin: "IE00CCCCCCC3", titulos: "13.00000000", importe: "130.00", fechaOperacion: "2026-05-03" }),
    ];
    const { activities, conversionWarnings, conversionBatches } = transform([...seed, ...legs], seedCash, CONFIG);
    expect(conversionBatches.map((b) => b.id)).toEqual(["c300>301"]);
    expect(conversionWarnings).toHaveLength(2);
    expect(activities.filter((a) => a.comment?.includes("[ref:000000000200]"))[0].activityType).toBe("SELL");
    expect(activities.filter((a) => a.comment?.includes("[ref:000000000201]"))[0].activityType).toBe("BUY");
  });

  it("keeps a cross-currency switch as BUY/SELL with its fxRate", () => {
    const legs = [
      fondosRow({ numOperacion: "200", operacion: "BAJA IIC SWITCH", isin: "IE00AAAAAAA1", titulos: "10.00000000", importe: "100.00", fechaOperacion: "2026-03-02", fechaLiquidacion: "2026-03-04" }),
      fondosRow({ numOperacion: "201", operacion: "ALTA IIC SWITCH", isin: "IE00USDUSD01", divisa: "USD", titulos: "5.00000000", importe: "110.00", fechaOperacion: "2026-03-03", fechaLiquidacion: "2026-03-05" }),
    ];
    const fxRates = { [fxRateKey("USD", "2026-03-05")]: 0.91 };
    const { activities, conversionWarnings, conversionBatches } = transform([...seed, ...legs], seedCash, CONFIG, [], [], fxRates);
    expect(conversionBatches).toHaveLength(0);
    expect(conversionWarnings.map((w) => w.reason)).toEqual([
      expect.stringMatching(/different currencies \(EUR\/USD\)/),
      expect.stringMatching(/different currencies \(EUR\/USD\)/),
    ]);
    const buy = activities.find((a) => a.symbol === "IE00USDUSD01")!;
    expect(buy.activityType).toBe("BUY");
    expect(buy.fxRate).toBe("0.91");
  });
});
