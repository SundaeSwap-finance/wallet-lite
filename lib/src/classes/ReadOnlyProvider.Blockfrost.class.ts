import type { BlockFrostAPI, Responses } from "@blockfrost/blockfrost-js";
import type { Cardano } from "@cardano-sdk/core";

import { ReadOnlyProvider } from "./ReadOnlyProvider.Abstract.class.js";

export class ReadOnlyBlockfrostProvider implements ReadOnlyProvider {
  blockfrostProjectId: string;
  baseUrl?: string;
  api?: BlockFrostAPI;

  /**
   * @param baseUrl Base of a Blockfrost-compatible API, without a trailing
   * slash. Defaults to blockfrost.io for the wallet's network.
   */
  constructor(blockfrostProjectId: string, baseUrl?: string) {
    this.blockfrostProjectId = blockfrostProjectId;
    this.baseUrl = baseUrl;
  }

  private __baseUrl(network: 0 | 1): string {
    return (
      this.baseUrl ??
      `https://cardano-${this.__networkName(network)}.blockfrost.io/api/v0`
    );
  }

  private __networkName(network: 0 | 1): string {
    if (network === 1) return "mainnet";
    if (this.blockfrostProjectId.startsWith("preprod")) return "preprod";
    return "preview";
  }

  async getBalance(address: string, network: 0 | 1) {
    const response = await fetch(
      `${this.__baseUrl(network)}/addresses/${address}`,
      {
        headers: {
          project_id: this.blockfrostProjectId,
        },
      },
    );

    const result = await response.json();

    if (!response.ok || "error" in result) {
      throw new Error(
        `Blockfrost getBalance failed: ${result.message || result.error || response.statusText}`,
      );
    }

    // Imported here, not at module scope: the package root re-exports this
    // class, and bundlers that keep every static import behind that barrel
    // (esbuild, for one) would otherwise load @cardano-sdk/core, /crypto and
    // /util, libsodium included, up front for consumers that never build a
    // read-only wallet.
    const core = await import("@cardano-sdk/core");

    // Build our value.
    const value = this.__getValueFromAmount(
      core,
      (result as Responses["address_content"]).amount,
    );

    // Return the cbor.
    return value.toCbor();
  }

  private async __fetchUtxoPage(
    address: string,
    network: 0 | 1,
    page: number,
  ): Promise<Responses["address_utxo_content"] | null> {
    const response = await fetch(
      `${this.__baseUrl(network)}/addresses/${address}/utxos?count=100&page=${page}`,
      {
        headers: {
          project_id: this.blockfrostProjectId,
        },
      },
    );

    const result = await response.json();

    if (!response.ok || "error" in result) {
      if (page > 1) return null;
      throw new Error(
        `Blockfrost getUtxos failed: ${result.message || result.error || response.statusText}`,
      );
    }

    return result as Responses["address_utxo_content"];
  }

  async getUtxos(address: string, network: 0 | 1) {
    const PAGE_SIZE = 100;
    const BATCH_SIZE = 5;

    const firstPage = await this.__fetchUtxoPage(address, network, 1);
    if (!firstPage || firstPage.length === 0) return [];

    const allResults: Responses["address_utxo_content"] = [...firstPage];

    if (firstPage.length === PAGE_SIZE) {
      let batchStart = 2;
      while (true) {
        const pageNums = Array.from(
          { length: BATCH_SIZE },
          (_, i) => batchStart + i,
        );
        const pages = await Promise.all(
          pageNums.map((p) => this.__fetchUtxoPage(address, network, p)),
        );

        let done = false;
        for (const page of pages) {
          if (!page || page.length === 0) {
            done = true;
            break;
          }
          allResults.push(...page);
          if (page.length < PAGE_SIZE) {
            done = true;
            break;
          }
        }
        if (done) break;
        batchStart += BATCH_SIZE;
      }
    }

    const [core, { Hash32ByteBase16 }, { HexBlob }] = await Promise.all([
      import("@cardano-sdk/core"),
      import("@cardano-sdk/crypto"),
      import("@cardano-sdk/util"),
    ]);
    const { Cardano, Serialization } = core;

    const formatted = allResults.map((r) => {
      return Serialization.TransactionUnspentOutput.fromCore([
        Serialization.TransactionInput.fromCore({
          index: r.output_index,
          txId: Cardano.TransactionId(r.tx_hash),
        }).toCore(),
        Serialization.TransactionOutput.fromCore({
          address: Cardano.PaymentAddress(r.address),
          value: this.__getValueFromAmount(core, r.amount).toCore(),
          datum: r.inline_datum
            ? Serialization.PlutusData.fromCbor(
                HexBlob(r.inline_datum),
              ).toCore()
            : undefined,
          datumHash: r.data_hash ? Hash32ByteBase16(r.data_hash) : undefined,
        }).toCore(),
      ]).toCbor();
    });

    return formatted;
  }

  private __getValueFromAmount(
    { Cardano, Serialization }: typeof import("@cardano-sdk/core"),
    amount?: { unit: string; quantity: string }[],
  ) {
    if (!amount) {
      amount = [
        {
          unit: "lovelace",
          quantity: "0",
        },
      ];
    }

    const lovelace = amount.find((a) => a.unit === "lovelace");
    const assets = amount.filter((a) => a.unit !== "lovelace");

    // Build our token map.
    const tokenMap = new Map<Cardano.AssetId, bigint>();
    assets.forEach((asset) => {
      const matchingEntry = tokenMap.get(Cardano.AssetId(asset.unit)) || 0n;
      tokenMap.set(
        Cardano.AssetId(asset.unit),
        BigInt(asset.quantity) + matchingEntry,
      );
    });

    // Build our value.
    const value = Serialization.Value.fromCore({
      coins: BigInt(lovelace?.quantity || 0),
      assets: tokenMap,
    });

    return value;
  }
}
