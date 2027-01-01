import { Data, Effect, Path, Record, Schema } from "effect";
import type { StackFailureKind } from "./FailureKind.ts";
import { makeArtifactStore } from "./preparation/ArtifactStore.ts";
import { SLIM_IMAGE_GHCR_REGISTRY, slimReleasesUrl } from "./preparation/SlimEndpoints.ts";
import {
  makeSlimServicesSource,
  type SlimServicesArtifact,
} from "./preparation/SlimServicesSource.ts";

type NativeTarget = SlimServicesArtifact["target"];

export type ServiceKind =
  | "database"
  | "rest"
  | "auth"
  | "realtime"
  | "storage"
  | "imgproxy"
  | "functions"
  | "studio"
  | "pgmeta"
  | "mail"
  | "analytics"
  | "pooler";

/** A catalog artifact: a stack service kind, or an artifact only the legacy `supabase start` runs. */
export type ArtifactKind = ServiceKind | "vector";

const isServiceKind = (kind: ArtifactKind): kind is ServiceKind => kind !== "vector";

export class ArtifactError extends Data.TaggedError("ArtifactError")<{
  readonly message: string;
  readonly service?: string;
  readonly version?: string;
  readonly platform?: string;
  readonly cause?: unknown;
  readonly kind?: StackFailureKind;
}> {}

/** Lowercase hexadecimal SHA-256 digest. */
const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));

/** Content digests of one native target's published archive and manifest. */
export const NativePin = Schema.Struct({ archive: Sha256, manifest: Sha256 }).annotate({
  identifier: "NativePin",
});
export interface NativePin extends Schema.Schema.Type<typeof NativePin> {}

/**
 * One published slim-services revision of an upstream version, pinned by content. A pin stands
 * alone and need not be in the compiled catalog; a service kind's executable and runtime paths
 * come from its artifact definition.
 */
export const ArtifactPin = Schema.Struct({
  upstreamVersion: Schema.String,
  revision: Schema.Int,
  /** `ghcr.io/supabase/cli/<service>:<release version>@sha256:<digest>`. */
  image: Schema.String,
  /**
   * The exact upstream image this release was built or mirrored from, as slim-services recorded
   * it: the release manifest's `upstream_image` for a derived service, or the release's
   * `oci-provenance.json` `source` for a mirrored one (vector, mailpit, imgproxy). Normalized to
   * the Dockerfile's `FROM` form — no leading `docker.io/`, no digest — so legacy non-slim mode
   * can use it as the upstream tag directly.
   */
  upstreamImage: Schema.String,
  natives: Schema.Struct({
    "darwin-arm64": NativePin,
    "linux-amd64": NativePin,
    "linux-arm64": NativePin,
  }),
}).annotate({ identifier: "ArtifactPin" });
export interface ArtifactPin extends Schema.Schema.Type<typeof ArtifactPin> {}

/** The pin each stack service runs, chosen once per command and written into every creation. */
export type ArtifactSelection = Readonly<Record<ServiceKind, ArtifactPin>>;

/** The published release version, `<upstream>-r<revision>`. */
const releaseVersion = (pin: ArtifactPin): string => `${pin.upstreamVersion}-r${pin.revision}`;

interface ArtifactResolution {
  readonly service: ArtifactKind;
  /** Upstream version. */
  readonly version: string;
  readonly releaseVersion: string;
  readonly image: string;
  readonly natives: ArtifactPin["natives"];
  readonly executablePath: string;
  readonly requiredRuntimePaths: ReadonlyArray<string>;
}

export interface PreparedNativeArtifact {
  readonly service: ArtifactKind;
  readonly version: string;
  readonly root: string;
  readonly executable: string;
  /** The generation's digest lock file; a native workload spawned from `root` pins this too. */
  readonly lockPath: string;
  /** Whether this call downloaded the generation or found it already installed. */
  readonly outcome: "cached" | "downloaded";
}

interface ArtifactDefinition {
  readonly sourceService: string;
  readonly defaultPin: ArtifactPin;
  /** Compiled pins keyed by upstream version. */
  readonly pins: Readonly<Record<string, ArtifactPin>>;
  readonly requiredRuntimePaths: ReadonlyArray<string>;
  readonly executablePath: string;
}

const definition = (
  sourceService: string,
  pin: ArtifactPin,
  executablePath: string,
  requiredRuntimePaths: ReadonlyArray<string> = [executablePath],
  additionalPins: Readonly<Record<string, ArtifactPin>> = {},
): ArtifactDefinition => ({
  sourceService,
  defaultPin: pin,
  pins: { [pin.upstreamVersion]: pin, ...additionalPins },
  requiredRuntimePaths,
  executablePath,
});

const definitions: Readonly<Record<ArtifactKind, ArtifactDefinition>> = {
  database: definition(
    "postgres",
    {
      upstreamVersion: "17.12.0.012",
      revision: 0,
      image:
        "ghcr.io/supabase/cli/postgres:17.12.0.012-r0@sha256:997626519a7e706114c382bf5e297a66e70d0c34a60325c494f81b7089906381",
      upstreamImage: "supabase/postgres:17.12.0.012",
      natives: {
        "darwin-arm64": {
          archive: "25cf197e5f712ef606ec83a53b21972eb31942cdf363233dcc5a21d374a3f8f5",
          manifest: "2f2906a402b361f7c597573cf7daf0b3c7eec2d18d93ba001a97245592f034eb",
        },
        "linux-amd64": {
          archive: "7965118a8dd40d45826fc68b5471e62a5dce82028442a66db489801e814881af",
          manifest: "ee4f5cda89271d81f2447b0c70b2c8d7707a0a0fa1ef23fe160d11c9eb122944",
        },
        "linux-arm64": {
          archive: "b11ca0ff1c1b4df57f525a5a544edb7bfc2186865cf4ccee97567d5eee739e91",
          manifest: "3100015aa069f8ef299ff27280468ce82b615c160d707c3cbd4fda37ac41965e",
        },
      },
    },
    "bin/supabase-postgres-start",
    [
      "bin/supabase-postgres-start",
      "bin/postgres",
      "bin/pg_dump",
      "bin/pg_dumpall",
      "bin/pg_prove",
      "bin/psql",
    ],
    {
      "15.20.0.012": {
        upstreamVersion: "15.20.0.012",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:15.20.0.012-r0@sha256:1841d1b3781717e6b52772f4412433bc6d395d34bdca219463b51b12e48b2cb8",
        upstreamImage: "supabase/postgres:15.20.0.012",
        natives: {
          "darwin-arm64": {
            archive: "230ac13cebeacf117b02feb76771ceb86b8440e87a1438f5bbb3a591c9fa9b5d",
            manifest: "262f7872d046e795917aca448040849dadc1ed5283cc3625bbaa664aa0da947c",
          },
          "linux-amd64": {
            archive: "c8ffb974253e4fa1ecfb018c6aabd0a8cf91578c6bf7d97410fc56abfa4d1491",
            manifest: "8c624d6a4e0df403a058c2da96083227aed044473969ad48a7c09a2f714b4f06",
          },
          "linux-arm64": {
            archive: "53bd5cd820472a3808c6931a7e35b2721178934ae64b9ef5dacd5e0538ac08d8",
            manifest: "a37b308b5e2e2078f1b7f84073f87ec6e220345cbfd5016eebdb72c7de28a808",
          },
        },
      },
      "17.11.0.002-orioledb": {
        upstreamVersion: "17.11.0.002-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.002-orioledb-r0@sha256:8bfda219b7748273a46c3f097df3562a73087df8170ca4be4316f8215bf6b765",
        upstreamImage: "supabase/postgres:17.11.0.002-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "66670aca62cb96a5eb555bc6d0b39e1e2581247b664c75bb3325a44eac475843",
            manifest: "2a0ac16cc7cfa78a44a3876cdacd8f77622a85c55458bd80fa465daaab76b478",
          },
          "linux-amd64": {
            archive: "a2ea7fdd73f5f516db52ae05ca6ea52d8c94423177503f42ee8c9c2dd2474104",
            manifest: "71d538e058c642b6cf7277f935074c3022b45a464079f9797ab0656d2edf2bdb",
          },
          "linux-arm64": {
            archive: "981c0c74ca229bb1744675527599d1180a9adef85314d2d4c0e46406c5cfa0bd",
            manifest: "3faab299bedc021f5e7208d761614f3ee8a3fe08439de901a94ba2889ede404f",
          },
        },
      },
      "17.11.0.005-orioledb": {
        upstreamVersion: "17.11.0.005-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.005-orioledb-r0@sha256:aa141c2d1f9b0eb2e96681781f6ff2226f6f29466308e660be565b7eb781462f",
        upstreamImage: "supabase/postgres:17.11.0.005-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "5526b890ac015f4714f6dee460acc9aa0687e35f156cf437544f16fdfe812ba7",
            manifest: "dde250a7063b05ea39329b00911397976357a037c3446fa1f6b6a66e5a49cb65",
          },
          "linux-amd64": {
            archive: "a5ebf59e43cd247819f2ce6a43cd3481baf2caf2492d39f04f1484c1bc71f499",
            manifest: "6611a0d4e0e78faa477e00b43f48737be126ed8f2484f2ebf95658b8b2bdaefa",
          },
          "linux-arm64": {
            archive: "772b2324480bff79fdc4fd0c018b7c23295b63566997db3e65cafc51178a9f08",
            manifest: "1d1ad6a4c30b8417880ba818cdd4dc29e69acd87a5c874e1e766be025636b954",
          },
        },
      },
      "17.11.0.006-orioledb": {
        upstreamVersion: "17.11.0.006-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.006-orioledb-r0@sha256:d1b3cb9421c5448dd1d226856344ef7abdd828a6d27722a1de11b3c0f5c46fc7",
        upstreamImage: "supabase/postgres:17.11.0.006-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "6e6a90857cf3f6637b22e182856b18425fe6c12af80ef065b6dce736ce5a914c",
            manifest: "5433b222cc40036069ab60fdfdf1e468c2ca1268a01f505b6a835c62f770abb8",
          },
          "linux-amd64": {
            archive: "b7ea7bcd9953e4dec1af75d26e2a96cd753d8ebafb12f01c91d0baf0d2fbe6e2",
            manifest: "280b0d449ae5ca09631cf362bd8c228abff638bafc832f39849a13828e66fc88",
          },
          "linux-arm64": {
            archive: "b5bd6e730b89c3c150107740e1489b0bc1ce2ea3e8f802470e4c2bd7f88570e2",
            manifest: "0cde8aff915fb425db9dadffbd3c0307b420f4e1c2b1b3a1c0dc1849ef296c47",
          },
        },
      },
      "17.11.0.007-orioledb": {
        upstreamVersion: "17.11.0.007-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.007-orioledb-r0@sha256:a62869318bce0ad728467c2ff3e15738cfb5d99cb766e052e8534960975afa01",
        upstreamImage: "supabase/postgres:17.11.0.007-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "aedf303d33aaafdd109750d4c8435bb799b106b64a9241e03abb301eba37353b",
            manifest: "2786921fac103062604afa982d182e169d635775964be94f1dced810e8d01741",
          },
          "linux-amd64": {
            archive: "534128c4c64693b5625ab2cc17f0c26be98e96d0a98eeb6e8c8d1b7e3805a940",
            manifest: "eb3bb0177288d468abf5cb6e86ea0f9af69b165e72e3f6244dbd2551d87eca13",
          },
          "linux-arm64": {
            archive: "7122ddc908d48833c1c8f4410921a634ff98d86ac61b1d88d996bb053ef168e3",
            manifest: "99ded1c4adf9a1a8ed3798463abad775e07f0231b5f421706bc2ce42290c9cc5",
          },
        },
      },
      "17.11.0.008-orioledb": {
        upstreamVersion: "17.11.0.008-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.008-orioledb-r0@sha256:99d6197f871836ca0db2780d6394a3e906581a9afacc135a4aed64ad2440e3d3",
        upstreamImage: "supabase/postgres:17.11.0.008-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "2d226fa1638651e93f2b093d1db29385b9994370e3600441202fe0916cf0f83a",
            manifest: "27bf40f038982607558233465e8c582d58620d2d7c22cf2efa32de086a34aa84",
          },
          "linux-amd64": {
            archive: "807f8e70001ce2c7d770e2e93187cd5b88d00351d2f0e69aecc7ed994ebfb662",
            manifest: "f1fa6e01e1230b66bad4e3b4d097b0ad9802a93e97b102a6114f1c04e0f7e024",
          },
          "linux-arm64": {
            archive: "5dae0486dc909c0831b73b29edd8bfe84904781796d5cfd9ca5d4b0946e6f741",
            manifest: "21287142ea7a0df316ae83acf796e76704e53d0db254dad8a43cab0897346d02",
          },
        },
      },
      "17.11.0.011-orioledb": {
        upstreamVersion: "17.11.0.011-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.011-orioledb-r0@sha256:4fd10c449c500bac93c5b481e5fd1243a88cd5e73dccff114c07502ca6efc903",
        upstreamImage: "supabase/postgres:17.11.0.011-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "9bfcbf53f022134a7cf59118614d76f58f99601024c7da1dcc02c469e20e0dce",
            manifest: "051a0903da4a114c506ccb5aa3882226fccc696399b9bdc0fa319b7673d430c0",
          },
          "linux-amd64": {
            archive: "dc1b6ed700c84b487348885a0a30ebaf9d1a51d273ca3fa61f52ab7c5020a7d8",
            manifest: "fe7de179c5c0557239fcef08afbcc2d881ba440e0241db211d7de39af010f908",
          },
          "linux-arm64": {
            archive: "42140929c1fb386fbbb80af2d1fba005990c85f5e25434949ae0d5011ea7ecf6",
            manifest: "d6bc300af6ded866b47c945cb65d861f99c607b9d7c703710e75e32b9fd9c9ab",
          },
        },
      },
      "17.11.0.013-orioledb": {
        upstreamVersion: "17.11.0.013-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.013-orioledb-r0@sha256:8d69e5ca7393e3cee525f414bf5daed91bcd3461084668b98f8a89561395ba4a",
        upstreamImage: "supabase/postgres:17.11.0.013-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "a881ef4a9efd0cf6c72cc8dc7907eb5b3d076abd65dafede14dcf6557c2581b9",
            manifest: "1bd52c8e25dcb8c87176f1536d0c28f4cf1a43a48c8e4b91ce35a337d1840912",
          },
          "linux-amd64": {
            archive: "0f3c2e89d0e91a5b8f88e68e5781c1ba8ed98f05a6119b25b5611e0da46ef9ea",
            manifest: "39abc97b5fb7417264014f098b8588332b984d383f7530416d4f7189f48c46e3",
          },
          "linux-arm64": {
            archive: "8cf2a264a0b91186df4d12a49879426ecf4771495751cb02ef29af7b52244939",
            manifest: "8dbc5ebdb5861a8b195e273b1a27c235d8ce856c521fe5c6f6201f0a1b43b692",
          },
        },
      },
      "17.11.0.014-orioledb": {
        upstreamVersion: "17.11.0.014-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.014-orioledb-r0@sha256:84b387ecc92f0620e3d631664407e8a47a0458614b389819fcf26cc9a13f5c78",
        upstreamImage: "supabase/postgres:17.11.0.014-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "51e16bea69ab5383da314b6c765274d9eeb774b0ea44afc1332f7f8bb0750a7d",
            manifest: "df51d1aa8967a3e649d936cc5e626c4825e8b6dee2e8a608d439b6c1d94f4f8a",
          },
          "linux-amd64": {
            archive: "613919ab34b9fdd176823fc81d56cb22d4122375bd7cab90be8e1d067e23e2a7",
            manifest: "35c45eb73eef8c44ca101aafa19729d386907c1463bd1a7c176ed3f167f56a4c",
          },
          "linux-arm64": {
            archive: "45288a3cdfc37d26ee577b334cb3c1df8a71e45ae3b225054e374f1521c65751",
            manifest: "740f056ce4fa7a5711f9daa9f7d5ad7e97f90209275ad6a9d4094563defdf04e",
          },
        },
      },
      "17.11.0.016-orioledb": {
        upstreamVersion: "17.11.0.016-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.016-orioledb-r0@sha256:2286b11ef44d36af9bdd18b9043d9e7ba37b414541c10d60bb3a9688e6ce1949",
        upstreamImage: "supabase/postgres:17.11.0.016-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "e7f046cdc2b24f3bb4b0593f64b2d30bd4d85d33fa8aa5b2e86eaf0e38a586e6",
            manifest: "dcf0aaa6134cd1276147fae8faaa0011bd90f6b89440cb7f3f188aadd0dd5f1a",
          },
          "linux-amd64": {
            archive: "32f4b9e5fcf241ccdcb4b59811a61fe0f37103b559f88f60e0802d06e0a540ba",
            manifest: "a2ca6468c7ab885df87ff5285413146a7ce1fb0f0ca78825832d0c1feb839f70",
          },
          "linux-arm64": {
            archive: "62345e735463eb5f5910b729075278a28f1988d95e985047794b1801ec4ab0e7",
            manifest: "321c5069a28a819cbf938ea5859f63e81e7698cbb10a5c9c0fb213d2844f88a8",
          },
        },
      },
      "17.11.0.017-orioledb": {
        upstreamVersion: "17.11.0.017-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.017-orioledb-r0@sha256:21e4be21bff828cf4164de76b526d695a5f58c7ba7bfeb152fc7a2065e82c9d1",
        upstreamImage: "supabase/postgres:17.11.0.017-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "99055a53bd70fd72f5b42edf507f2f97fd9e1fcad85839f34cfb7958e5757752",
            manifest: "b0dee24eb192969ec1dd2fbeca6f1f68f03e0a3f5760bd4b862796d4b7500bd1",
          },
          "linux-amd64": {
            archive: "055f40a1bd648fac00d520f13e27a0b399f0495a327e89f3c3a02fdc462f4330",
            manifest: "e284e1fc51a301cfb34866c31cd51224ca8d2adbcbbe96b3c7453530ff4d1b9f",
          },
          "linux-arm64": {
            archive: "14baf5cfc84330a64e04f7ce28762a60dcde8fcff41bef85ce4c6491b3c7daf4",
            manifest: "63f5b996fd842560f33b499bc36b0f8674cac2ab5b8941db22066f5b35ee6420",
          },
        },
      },
      "17.11.0.018-orioledb": {
        upstreamVersion: "17.11.0.018-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.018-orioledb-r0@sha256:5f160baf2fc9eb544aafa8dd33231a611d5c725242f0ecb89c41a422f35e3335",
        upstreamImage: "supabase/postgres:17.11.0.018-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "ea145998919ee892a0f1b7d52163ba4d3665acc492a033f250a0de76b44886fb",
            manifest: "c096a92f791110c000932877e1b6f83455a82d2da8cf9d7c273cbbbc8952721f",
          },
          "linux-amd64": {
            archive: "eb715a98ed54059ca67fedf0c1bef6d8dce8e33d964d10531bce56dbe061459c",
            manifest: "ce76378b7b29c3f47e16f70918e9357193eb229ef4cb30edb3a5c38b0fc3db03",
          },
          "linux-arm64": {
            archive: "b8077d9a167a8341444d3185dbcb3cf57d5768f179ab7082740ba64d75925feb",
            manifest: "57cbddaca5c392325b570c4e1f8166dbfce32c8e31ab0ad49d7fd88ce634d1d7",
          },
        },
      },
      "17.11.0.019-orioledb": {
        upstreamVersion: "17.11.0.019-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.019-orioledb-r0@sha256:5911e8f3d001153046fd0177ebeabcf9772b1a4d5478f8bfd9bc6e1a4bd64b62",
        upstreamImage: "supabase/postgres:17.11.0.019-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "0e9635a6a41fede0f55cb938064d97321f0be722a910ee3637b9e55d4cb97515",
            manifest: "5bf57accc77cb26f64994b528cc35abb2e641f48e55508c0d7db6e7abeebb5d7",
          },
          "linux-amd64": {
            archive: "11d04a2e30b660eadda15215be05647551ab93830fc40f03b897b8e12561d0ca",
            manifest: "726235ccb391875b784f6848a3867da3a4aceb242e463449012942c4ffcfe550",
          },
          "linux-arm64": {
            archive: "507164e13269da078fa51cac6050780989a5db11f4ffd0bc2e901f59cc2ab2fb",
            manifest: "f37fa08776d655e21fc783db8f90c46ce5ff99a896d49cf3c9df6acacc7eae2c",
          },
        },
      },
      "17.11.0.020-orioledb": {
        upstreamVersion: "17.11.0.020-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.020-orioledb-r0@sha256:b33445efd7ddc0c94dc26dd3ad8597079c90b363f254b13f1833add645351da6",
        upstreamImage: "supabase/postgres:17.11.0.020-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "b0efe12e1405bdbdbb5636b1dfd6d09bfe90d8fa34f4534cd31b2e033c5f7383",
            manifest: "77798d92b31a3242668b3c9359cdc682841834bc25357639812eeffa31feb0a0",
          },
          "linux-amd64": {
            archive: "1c093918f3def10f89a6e34a88ae61142875a76e4d330899c32017ef63b5f6e5",
            manifest: "6539bb4a636a9bf98e21c2e07774c2683b87543b2e494f323f998631b8d4269e",
          },
          "linux-arm64": {
            archive: "dc9de32ba71aad9990d95362d617be3d6d3ec1d05e257c1029d33df736c7f7c1",
            manifest: "a6e240afb2e8afdf2cadd2f384b64869018b90cff939b2a24d47e887665014a9",
          },
        },
      },
      "17.11.0.021-orioledb": {
        upstreamVersion: "17.11.0.021-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.021-orioledb-r0@sha256:776e8813c2869e5f153a6f0b790e2daf77d3ccd0cc7c72bd202d331dc3b30207",
        upstreamImage: "supabase/postgres:17.11.0.021-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "b5963b4aa262497fd9feca1637c57036e9c791c0d5ea9fd4859873351e4cfd3a",
            manifest: "ea61562a06ad1bc1b55d733ff7578036438792d22030625a11f51d4200ee33fa",
          },
          "linux-amd64": {
            archive: "541faf0f6827eb1cb6d4af08daec12e470b3736c61c86f08964f6d732d9b4df9",
            manifest: "fddfb0be4d929fbd6f4e00e802a965ddf329a52f680e7efbdadd35fc3ca6724c",
          },
          "linux-arm64": {
            archive: "4c12fd64e7c314466622ddba4625a1c9168ebc145c68811c60435cb9707cb8d4",
            manifest: "4b588cffd7b2e6b283c53a13bd6e35ab307fdc250571fa296a95c8bf1316d8a2",
          },
        },
      },
      "17.11.0.023-orioledb": {
        upstreamVersion: "17.11.0.023-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.023-orioledb-r0@sha256:0d648f342c8b644eb8085f2a75d9f27104e350c43d224ac32f34afa7f1ceb381",
        upstreamImage: "supabase/postgres:17.11.0.023-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "8260a23cbd34dc87ab5217b90f5dd9263ddab71e1038e67cfbc760be002eb100",
            manifest: "d9d84c93406cfca613ef90aae315987e3cf93fc6b4e57b12d8e463f61228dbbc",
          },
          "linux-amd64": {
            archive: "58abf6b506b9b95753ac623ca46554889ac52e59ce57fcff95a42cd308744181",
            manifest: "7196e90960de0280634e588659dc9bd44f7e6872a426588d6a4fa4f55fbc754f",
          },
          "linux-arm64": {
            archive: "50a514b06483c15892664131cc9e568f7b46796bc6e4477f79502335493cd421",
            manifest: "10b091f6b8e97dff60e237d0559e8ceaf460fcc3b426dfd2e23ed1dbda93a401",
          },
        },
      },
      "17.11.0.024-orioledb": {
        upstreamVersion: "17.11.0.024-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.024-orioledb-r0@sha256:0b878d1a58f73c2c81d4d15a7e18085f91f75f62e5f566fbd941a97647543241",
        upstreamImage: "supabase/postgres:17.11.0.024-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "fb93cb15e0f8bcca78efb90434d988b6a10375f8bfe4aed6c158c055e537745c",
            manifest: "6d200251c6d65c4317e03e189964c4158d15c3f893f7b1fbb948507c04dff7a7",
          },
          "linux-amd64": {
            archive: "3f355301c05a028c74c770dbfba6144d60578b0211d1e0865a4d39a931884254",
            manifest: "6a1493228153392de15ca4d6fda1a0000925f0e20cf632fc1a3535603885d390",
          },
          "linux-arm64": {
            archive: "a8848681c965855ccae07b508b23e82327e3be075ce89c1a7398093e5fce8483",
            manifest: "06748ddbdd5c8c0fc8a8490d59ebb227c330a225c6210856814d050f8ea2a247",
          },
        },
      },
      "17.11.0.025-orioledb": {
        upstreamVersion: "17.11.0.025-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.025-orioledb-r0@sha256:58b69cf77d802ed17c273b6b5a0722cf6812ca0f67bd0f72692ba3e4cab023e8",
        upstreamImage: "supabase/postgres:17.11.0.025-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "61bed61689fcc37ed400e8cbba08d87d94f46f8b6b547dd41d2e1e3445338e41",
            manifest: "36247264cf39424625db709d2073e25675cc9dd1f615e2d59e46fcb306503feb",
          },
          "linux-amd64": {
            archive: "97776b4ca98a8815d5a37ba077395365beeccf91833bbb5133aca700944efd1d",
            manifest: "31f1ae928608b5cf485a94fca794a0c42206f2a00bafe41d72105643cdad7d75",
          },
          "linux-arm64": {
            archive: "d3d99becc1493e9dec6be893c4858ab5253b05cd169116ebfc7c6dc2c3aba704",
            manifest: "85cb0893a68b4e64cd04f0ddc85f1ddc570e0075a1a154e5008fb8643eeb4b83",
          },
        },
      },
      "17.11.0.027-orioledb": {
        upstreamVersion: "17.11.0.027-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.027-orioledb-r0@sha256:c76ade68477efc91a11e775c12f2ae10c47249c1dbca347640b3874d1f5f603e",
        upstreamImage: "supabase/postgres:17.11.0.027-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "e392a85d285630c93163fc3e03c582ea683ef7fe01fc5a5014517052f91470f6",
            manifest: "cb8f98f952bb4df133a428e10d9bd28f4832cec5772eb78b19c5adcd2f924c13",
          },
          "linux-amd64": {
            archive: "dba575b87eddddc8372faaa5ec9be9e561c626c2a4c26be5a02108a97b812277",
            manifest: "79e61143226ecc25d16eec6bcd571e8d8b4a05e1fb6e21bec015ee175c910711",
          },
          "linux-arm64": {
            archive: "5c8bd122757822f9e912063e01ddf27251a4446c001b8fec59ef6c4ac1c16325",
            manifest: "ede161b03314d3c6f90586e32ca22e007315a2d1a4486ce8993ac5e3e0ac4d86",
          },
        },
      },
      "17.11.0.028-orioledb": {
        upstreamVersion: "17.11.0.028-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.028-orioledb-r0@sha256:e63c1799983b681fab55c97b06e0ebc5aedcae1e014d599c4b8f5bbc61a0fdcb",
        upstreamImage: "supabase/postgres:17.11.0.028-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "23e53c6547a05cbfd3b0f7f45a32a5bc73786e380e19ece49e8008b51a7bec72",
            manifest: "fecead3ea3016f3e02409130a698f2d274777061cf52c34c7b177378841f60c7",
          },
          "linux-amd64": {
            archive: "d0070a1c16d84970282f60977e2eca54ad0a4b0ef4c196128466dfd73645b98b",
            manifest: "7cf577c20c3de3887573ecb8ac0f859b08baebd18c94d9bc64168c0092c7ba45",
          },
          "linux-arm64": {
            archive: "cd596702da601cfe23ca7c1086b14fb1ebd11f33b7adfbed62a6dd1db4e6c59f",
            manifest: "481af47c3cc15005c064351dfd95d9a869a921cf663cce9a17665d3d27aa3921",
          },
        },
      },
      "17.11.0.029-orioledb": {
        upstreamVersion: "17.11.0.029-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.029-orioledb-r0@sha256:d08b12184a65263c278f32d2fad00ec2bbfdb0b60335dfa0040b577a33e567c0",
        upstreamImage: "supabase/postgres:17.11.0.029-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "aa15089ba335a0f9e579458d6ccb6dff73bd5216d4b0f69040fd6258def79dcf",
            manifest: "f6aaa93a162cf9cbd555ca9c2139a3182a4c8398e6eff9de5a0a5832eccfb594",
          },
          "linux-amd64": {
            archive: "5754c70e19b6ccb23307058bb923bf4243635a52853c6e9f5d44fa14a6f348ac",
            manifest: "c22c410bd62a2f691943a20a482928e8afb7e51e22e21ac92b47bde612bb505b",
          },
          "linux-arm64": {
            archive: "159a6701d6076ae551cc21d34cfc2f88b9dc86a55fdaefa45c8239476cc15eac",
            manifest: "c3378023fbdd85db5b1a3d61ff25960d10c5cfe1aa1bcff4a26085b777499eb6",
          },
        },
      },
      "17.11.0.030-orioledb": {
        upstreamVersion: "17.11.0.030-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.030-orioledb-r0@sha256:11b4789f80af9adcbfcfb929654283c93b7ed86feb9e0c7893acda30e364654c",
        upstreamImage: "supabase/postgres:17.11.0.030-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "9d435cfb0469e746b3b4adc84fa9e025ed0a99a219e921666dcac03647b72efb",
            manifest: "90dc258af3f91bf9cafe8a55089fd503ecc9d41cd24bd96e4d2c8a173b3800f4",
          },
          "linux-amd64": {
            archive: "9651907be2280f92ea96426b50b88e609cfe781cc8a22ae9d4d448987cdc2e34",
            manifest: "7bad914210f0c7e69f1a01f3cd5ae505ece9ecf4a2dc42efb6d629e2ef8acbc4",
          },
          "linux-arm64": {
            archive: "ca878a11a5995180ca969579c4f83a2ae04dc3c940c924c4424265f8bc01fe90",
            manifest: "d553b4699838cdb799c60d8b56b6efc9a026679a98d32a2af47c7b498f790ccd",
          },
        },
      },
      "17.11.0.031-orioledb": {
        upstreamVersion: "17.11.0.031-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.031-orioledb-r0@sha256:d02c9e1da74e6d51eba0d3d1c8e73464cabbbbe55be3dc61dd3e296c5352b19c",
        upstreamImage: "supabase/postgres:17.11.0.031-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "7355742c9dd9ba3b530ce374b84d874077d70670bf11c0bd269cd03266937070",
            manifest: "a50c974702fc6a76f4b64556f607cc04c7e4b03e251d5ef825e05ef3c408e75f",
          },
          "linux-amd64": {
            archive: "c0b62c6d79bfa1e5c058ec59d1fc22cbe6e21c8a115db7779188c1f7bb29f3b2",
            manifest: "1b5b3549a04a8c2ee281349be7d85c357335c1d9b914b8d6447adc0f32db6306",
          },
          "linux-arm64": {
            archive: "0c6647828f5a0547503a64de398d7b41e3dc95bab287549ead2ca32faf152b69",
            manifest: "daf1db817584053766024597487fae95d92549f814344b52255959c35db8ac30",
          },
        },
      },
      "17.11.0.032-orioledb": {
        upstreamVersion: "17.11.0.032-orioledb",
        revision: 0,
        image:
          "ghcr.io/supabase/cli/postgres:17.11.0.032-orioledb-r0@sha256:45e955656a7dca2c35aa4885b3f93f55999ff9c123d4ffbe9f5d75c8555e73eb",
        upstreamImage: "supabase/postgres:17.11.0.032-orioledb",
        natives: {
          "darwin-arm64": {
            archive: "b667504c710b81a2efc541d45c184274db4c2fde73036a71b1ae0c78494df7b6",
            manifest: "6e8faca49aa9438f11a675b33c252a355a9cf3b1704f41b7bbd3de39ce9cf40e",
          },
          "linux-amd64": {
            archive: "d2a0ffbc88fdba4c741f222ce73a49518f8e6d3592045e3cd0acf17f20eb4723",
            manifest: "5df0eff499926c80fc053be7cef654181ac1dfd0f8b7cd77f3a81e3491796658",
          },
          "linux-arm64": {
            archive: "fb40c0d176aab5265328a3dc0d48ce19f35c67ea2d45e54ffd9767f5e2ddca26",
            manifest: "63f810b94139ba6571ecc976d8849bf0cc62ff3253077a44400b4102dc744c18",
          },
        },
      },
    },
  ),
  rest: definition(
    "postgrest",
    {
      upstreamVersion: "v16.8",
      revision: 0,
      image:
        "ghcr.io/supabase/cli/postgrest:v16.8-r0@sha256:af4796f4afffbf489cf3a3b713c86f4cff9f443739dbead23a9da4afc3115a72",
      upstreamImage: "postgrest/postgrest:v16.8",
      natives: {
        "darwin-arm64": {
          archive: "5ef00ab6de39dfa379a8718713b0be06b89e6b5c6a7ffc8a2249e869ed4c1d26",
          manifest: "74df854d9c968294d0d50c8aadf81f8cf41e7c50692f4bb22eda2c2d743f696d",
        },
        "linux-amd64": {
          archive: "fc6dafeff6ab6a6cc9d9052c62ab54efcfa6decb35233bf63b90e0898d8a8852",
          manifest: "fd394488f9cf94193fb2957b538dd0e755c391706f27daff28eb993e4d67f0ea",
        },
        "linux-arm64": {
          archive: "c8351f81752ecc624bfc176cc6a63115cf2abbb2bb8ed14ffbb0df32e78d959e",
          manifest: "a865c761f9c8d3d8f6269e4a498a4697c96707748470f537293b7282396e4e94",
        },
      },
    },
    "bin/postgrest",
  ),
  auth: definition(
    "auth",
    {
      upstreamVersion: "v2.200.0",
      revision: 0,
      image:
        "ghcr.io/supabase/cli/auth:v2.200.0-r0@sha256:577b9222af5d4c8d8d49149280d5c6a59c997170eba9b558b3030d01c47bbd9a",
      upstreamImage: "supabase/gotrue:v2.200.0",
      natives: {
        "darwin-arm64": {
          archive: "2870607fe5cd070f33b1ad8557d2b56f80bd5aaee00407accc3a99212679a54c",
          manifest: "ac73c9e343f48c08e52ec0756aca1d769412d3ee28c8df7bb3c6676bad07cc83",
        },
        "linux-amd64": {
          archive: "3dd359f1ca884ab82195c66a9c1078ca91ed2eb4cccb2a2368ebb145444f648a",
          manifest: "e8732d070e8c565f6b3c8b43bf5485cc3c3d049238b9ec12ece0341c8bdf1913",
        },
        "linux-arm64": {
          archive: "eddfb9a377d09e88983c688bf45ef4bdd562e8d9f76dde6289b1298f4d68db6b",
          manifest: "7c7c9ae38e6cf0c75fa3fc340e8a2eb481252f6dee6a2eb52a3e0d89a7bb6561",
        },
      },
    },
    "bin/auth",
  ),
  realtime: definition(
    "realtime",
    {
      upstreamVersion: "v2.196.0",
      revision: 0,
      image:
        "ghcr.io/supabase/cli/realtime:v2.196.0-r0@sha256:9734e1ede5c9fc6901adc1b643a983de64d74c8ebfb8cced684ef53de1facab1",
      upstreamImage: "supabase/realtime:v2.196.0",
      natives: {
        "darwin-arm64": {
          archive: "d1414ba76abea662db79be872043aab78cfbd8981f148f5b07a4301f9539e761",
          manifest: "afd1e3eafe370d2d343174642166dba2a6ecd9f36f8c28664f516a82bba82eeb",
        },
        "linux-amd64": {
          archive: "5c16a5ee299f487ef2c18ef1307f2ae236881cca1ceff591fba90179e06412ee",
          manifest: "c14805d6d7e739f5ffcbc6eebb979ecde618dd09f5c26ec7fdc001df974086e4",
        },
        "linux-arm64": {
          archive: "ab2c895745edfa0126884e7981c269619cc487f6e74c4e5704d627c7f9b4da82",
          manifest: "403340ee27d7e986090c84399c8c34095125dbc1684f7536b9e31e5e28fdc5c0",
        },
      },
    },
    "bin/server",
    ["bin/server", "bin/prepare"],
  ),
  storage: definition(
    "storage",
    {
      upstreamVersion: "v1.112.39",
      revision: 0,
      image:
        "ghcr.io/supabase/cli/storage:v1.112.39-r0@sha256:1eca0e35d96a43d2bf07f748ae8d24eb237d2fb5211c4798af7c0dcab175dbcc",
      upstreamImage: "supabase/storage-api:v1.112.39",
      natives: {
        "darwin-arm64": {
          archive: "101b0bb01bf0f1ee6d902addd63a21526e8c8a9c92e3fee53b18d9762edefdf4",
          manifest: "7bbcd2726c96fb4cc93896e5008688691e70e063159b31167727a1357b95588a",
        },
        "linux-amd64": {
          archive: "60e22f15f81255c3eec4075eada0de090eeec1b2a0a830e35590aae83d543f24",
          manifest: "244cf20ea9a8793f41c7e82b0d15bc088ce1eb8d7f4035503a15b634d8e33163",
        },
        "linux-arm64": {
          archive: "3e1a6c32b829939474b43617dbb11f32c7ef547dd109c0aef0faff69d1f5fa9f",
          manifest: "3b5298b71f980511864a919f07205325acf9285e19d65f7bb992a2dd8f9677fa",
        },
      },
    },
    "bin/storage",
    ["bin/storage", "bin/prepare"],
  ),
  imgproxy: definition(
    "imgproxy",
    {
      upstreamVersion: "v4.0.26",
      revision: 0,
      image:
        "ghcr.io/supabase/cli/imgproxy:v4.0.26-r0@sha256:f7011ddaba504ef0db94c6c7259568c8b58ae1031405397838afd6be7f079164",
      upstreamImage: "ghcr.io/imgproxy/imgproxy:v4.0.26",
      natives: {
        "darwin-arm64": {
          archive: "531e57cfc1002318cfd67569329b789191e985602ee18bc405f02668acac6724",
          manifest: "269e78d066fb7c3cd1b8947bcb0bfe0b3bf634948c97a9d070ae957424e15d6e",
        },
        "linux-amd64": {
          archive: "370116ff3eedc9a0519cac55c92abc774c210e570843d2055e49840cfcc84911",
          manifest: "8cd7f60b0bb40a023af3a7be0285148fe56c39ff3bb3ab7cfe0842fb1e0ed785",
        },
        "linux-arm64": {
          archive: "b5d16769ae3c89704e1cb7d36e3a421e07ce565d64f1e369a80b41e4930d141f",
          manifest: "a15b275c4b5690f8565522ce3f3ad44c5f388351c99fd31aa64e57e6385226cb",
        },
      },
    },
    "bin/imgproxy",
  ),
  functions: definition(
    "edge-runtime",
    {
      upstreamVersion: "v1.83.0",
      revision: 0,
      image:
        "ghcr.io/supabase/cli/edge-runtime:v1.83.0-r0@sha256:8e12282cb7d1f3d332a8166e4ce493f5ac9a76f91d0a86f59e034bf04c07f0eb",
      upstreamImage: "supabase/edge-runtime:v1.83.0",
      natives: {
        "darwin-arm64": {
          archive: "1e61c92472255e53906f732280dc4d68c55c299eaeb26fecca8971cdfadb9656",
          manifest: "14e56ba70a50cb6cdf229b767ab1baff0024eba717bb29e45779a3cea9424af6",
        },
        "linux-amd64": {
          archive: "eef766d56f090916841d0d7fe9cd7635e82b0733667f1c9d42cc2e02769a77de",
          manifest: "c911d6c38b7974c1bf54734e3c7a5d65a5962f5f1135c7c3cccd78aa2a6394e8",
        },
        "linux-arm64": {
          archive: "7b1dfddcc92a62a52cb1fe6f49d7890d8200f0e45b12e8e4d06eff31879cfef6",
          manifest: "d9b904fc35fcb8e9761797afd657b2e7960faec8fda8484262b2d77b6fd2f7b2",
        },
      },
    },
    "bin/edge-runtime",
  ),
  studio: definition(
    "studio",
    {
      upstreamVersion: "2026.12.21-sha-0ceff90",
      revision: 0,
      image:
        "ghcr.io/supabase/cli/studio:2026.12.21-sha-0ceff90-r0@sha256:416b61dd536480121e07494d8057d474a7dc1eb0a2665d50ddb108ba4aabd598",
      upstreamImage: "supabase/studio:2026.12.21-sha-0ceff90",
      natives: {
        "darwin-arm64": {
          archive: "601f6087071f9ac33553d76ab1e214096959040a118aca8431c20e145e674aae",
          manifest: "f32547c7375b48d601f812de686b76a6159a655c2c8b5689a18823e51f398cbb",
        },
        "linux-amd64": {
          archive: "27cb0d98a475b13d5afcdeb9e0da24125baf39bf84ffd4cf39bbd156f3d85fae",
          manifest: "0b95a254b51d0437ab92747d969ec39883626b3ff513de4a7d9ec6b8400a6d45",
        },
        "linux-arm64": {
          archive: "ebe0e9f5a5847fbfd8c81bd859bc21fb6e154e68b20bc2bdd8623d9ffc1a5ccb",
          manifest: "b58c5a22ac9a835f8c150c3ea5a64f1bca0a85691c080f67fb4ba2870676bf38",
        },
      },
    },
    "bin/studio",
  ),
  pgmeta: definition(
    "pgmeta",
    {
      upstreamVersion: "v1.1.2",
      revision: 0,
      image:
        "ghcr.io/supabase/cli/pgmeta:v1.1.2-r0@sha256:0f27fd7bc7a8b670812be8051b926e5ead0b6ff73dc7bbe27ef630f9367c21e5",
      upstreamImage: "supabase/postgres-meta:v1.1.2",
      natives: {
        "darwin-arm64": {
          archive: "984ceb742619a904cf2196738dfd6a9fb37e41ebc2908e88a69100b2e78d4fa8",
          manifest: "21ac98ff5bd5758891cac9009af2a0e18466d41fc6f7532a17bbdb8df148b6cc",
        },
        "linux-amd64": {
          archive: "075c27f627fc23bcbd06d43ee53d3555127718fc559a23e4dcd8e3c39220b8c7",
          manifest: "5611b24f8969b8f9f83659f8ce2ca2dfa379bc70a8766f211a73211fac999622",
        },
        "linux-arm64": {
          archive: "b5039775ed81d1bf9b17ea7a877b78b3aa710f2085bdf3cf898b3d36d13fe016",
          manifest: "ee572b95425fdfb1fb58406675591f0c794d1b634e4f4a7d4be9d2cd1a11874b",
        },
      },
    },
    "bin/pgmeta",
  ),
  mail: definition(
    "mailpit",
    {
      upstreamVersion: "v1.31.3",
      revision: 0,
      image:
        "ghcr.io/supabase/cli/mailpit:v1.31.3-r0@sha256:ed9b00c609e77e99c79b93f1178255ebc271868920f2c69a8d166bd5634ed10d",
      upstreamImage: "axllent/mailpit:v1.31.3",
      natives: {
        "darwin-arm64": {
          archive: "d460a6a55693a2a321ad83ebb83417b8078324751a744f982bb3512da0632712",
          manifest: "43177dc88b6f625bec6d98096e39c10f4cd10956081df01b5b7cebeeae47766a",
        },
        "linux-amd64": {
          archive: "57e39cb39b2288313e26abe9ae9300f6af9332abd1f76f4d67be533741b2c942",
          manifest: "36595519f40e406b17a0ce6e21f153400f217ae24b0365f0a5c495ff315b9f82",
        },
        "linux-arm64": {
          archive: "805b09d9008e9be2c6c9230e668bd2c6ab446eeae26389e91732f9e20b2c3f5f",
          manifest: "973b76700a5a865243bd5a5c36664121ed99c538d58633921cc8fd7c675e655c",
        },
      },
    },
    "bin/mailpit",
  ),
  analytics: definition(
    "analytics",
    {
      upstreamVersion: "v1.50.15",
      revision: 1,
      image:
        "ghcr.io/supabase/cli/analytics:v1.50.15-r1@sha256:2b03ec3120effe5d33c1e2ec4570a932fb60ce6a6851b4920a22388b4e8356c1",
      upstreamImage: "supabase/logflare:1.50.15",
      natives: {
        "darwin-arm64": {
          archive: "abfc9ba64e354129e8f8b0f38b43747a5dab48785fd3593d11e52cd6e0ff37bf",
          manifest: "60647643f5521089978dc20c6966b86ed939b9751b187cbb70e0de3fbd2479ac",
        },
        "linux-amd64": {
          archive: "7652456c1a1d73ac6fe10853bd8a38e79139b43fe796caec5725a3d0f225a3d8",
          manifest: "6c465af69e26ce8a9c15988d5dcbbae069e9a92b697962bfa86c4f3e601b8409",
        },
        "linux-arm64": {
          archive: "a75625d7c903d70e749b5ee776e2c5c98d51ee60ff92b28bb6684121fe0f3888",
          manifest: "ca2569304cf24e6abd4242b55dd0d20338f40532fbe6377a9accdc5d47ea47ab",
        },
      },
    },
    "bin/logflare",
    ["bin/logflare", "bin/prepare"],
  ),
  vector: definition(
    "vector",
    {
      upstreamVersion: "0.58.0",
      revision: 0,
      image:
        "ghcr.io/supabase/cli/vector:0.58.0-r0@sha256:5dcf67db0ee378caa87f3395cb9484ebe3e97bb0334d119f2ac33116e00c5773",
      upstreamImage: "timberio/vector:0.58.0-alpine",
      natives: {
        "darwin-arm64": {
          archive: "567245cf9a7d54eee45ecf74e1c9a61ca6d02cdca103edc7b32b005e54f4e632",
          manifest: "a973a763b00599858ceae8f304714fb99f785860112e9e0812ef0df8f81dd2ee",
        },
        "linux-amd64": {
          archive: "697f4fae35be3026474695bef16336f6fcfd429ce8cfba884c595896e96c30ec",
          manifest: "8989b8b061f08bd7653e9ae71c6ee0e5cf01a0b10f2d358fe3dbc671ec5b63e1",
        },
        "linux-arm64": {
          archive: "c66b8ad0a0dd0fdcb3e4ee36bae8040b7b23b44ec2b4023565ca335884268c1d",
          manifest: "992467ec68a99a6413468b9311294abb7a1f86b7857ad37f1f3bd9e6aecc9dbb",
        },
      },
    },
    "bin/vector",
    ["bin/vector", "share/doc/vector/config/vector.yaml"],
  ),
  pooler: definition(
    "pooler",
    {
      upstreamVersion: "v2.10.6",
      revision: 0,
      image:
        "ghcr.io/supabase/cli/pooler:v2.10.6-r0@sha256:9bc17295bfd406f32d496b7e2ec00b41be1172cbcce58cd9f55c4cfc655147d3",
      upstreamImage: "supabase/supavisor:2.10.6",
      natives: {
        "darwin-arm64": {
          archive: "5b70d7a6343137410ca8e7a5fc82e05582abe6c9017eacb731e41939f793c52c",
          manifest: "39e69c0c3a3fcfb5967ffffad582eaa76234b0c9fc10b7f6aa7ae117c8ada39b",
        },
        "linux-amd64": {
          archive: "5e973c327d23458c24f7b5322c4b23e0e2408b45265ddebd4d6b1d475342b594",
          manifest: "e2079f09dcc18c821fd9b6747a7230cfb3fc0887937e0961fab618b2217f1c7c",
        },
        "linux-arm64": {
          archive: "36b507a04bcd2a5302cd0af7dca66ea745aed74564ad4105477447426348967c",
          manifest: "ae61203038f8b0588283012d4cedd0def2748f9a2a33af22fd20223cd5bbc5c5",
        },
      },
    },
    "bin/server",
    ["bin/server", "bin/prepare", "bin/provision-tenant"],
  ),
};

const targetForPlatform = (platform: {
  readonly os: string;
  readonly arch: string;
}): NativeTarget | undefined => {
  if (platform.os === "darwin" && platform.arch === "arm64") return "darwin-arm64";
  if (platform.os === "linux" && platform.arch === "x64") return "linux-amd64";
  if (platform.os === "linux" && platform.arch === "arm64") return "linux-arm64";
  return undefined;
};

/** Selects native execution where the catalog publishes native artifacts, and Docker elsewhere. */
export const defaultRuntime = (
  platform: { readonly os: string; readonly arch: string } = {
    os: process.platform,
    arch: process.arch,
  },
): "native" | "docker" => (targetForPlatform(platform) === undefined ? "docker" : "native");

const platformText = (platform: { readonly os: string; readonly arch: string }): string =>
  `${platform.os}/${platform.arch}`;

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : typeof cause === "string" ? cause : String(cause);

/**
 * Public S3 copy of the release assets for hosts that block GitHub release downloads, such as
 * agent sandboxes that allow `*.amazonaws.com`.
 * @see ../../../infra/cli-artifacts/README.md
 */
export const SLIM_NATIVE_SUPABASE_S3_MIRROR =
  "https://supabase-cli-artifacts.s3.us-east-1.amazonaws.com";

/** ECR Public mirror of every slim image, under the same tags and digests. */
export const SLIM_IMAGE_SUPABASE_ECR_MIRROR = "public.ecr.aws/supabase/cli/";

/** Mirrors carrying a catalog slim image under the same tag and digest, in fallback order. */
export const slimImageMirrors = (image: string): ReadonlyArray<string> =>
  image.startsWith(SLIM_IMAGE_GHCR_REGISTRY)
    ? [`${SLIM_IMAGE_SUPABASE_ECR_MIRROR}${image.slice(SLIM_IMAGE_GHCR_REGISTRY.length)}`]
    : [];

const artifactFor = (
  service: ArtifactKind,
  resolved: ArtifactResolution,
  target: NativeTarget,
  releasesUrl: string,
): SlimServicesArtifact => {
  const sourceService = definitions[service].sourceService;
  const releaseTag = `${sourceService}-${resolved.releaseVersion}`;
  const assetName = `${releaseTag}-${target}`;
  const githubRelease = `${releasesUrl}/${releaseTag}`;
  const supabaseS3 = `${SLIM_NATIVE_SUPABASE_S3_MIRROR}/${sourceService}/${resolved.releaseVersion}`;
  const pin = resolved.natives[target];
  return {
    provider: "supabase/slim-services",
    service: sourceService,
    version: resolved.releaseVersion,
    releaseTag,
    target,
    archive: "tar.zst",
    assetName,
    sha256: pin.archive,
    manifestSha256: pin.manifest,
    mirrors: [
      {
        downloadUrl: `${githubRelease}/${assetName}.tar.zst`,
        manifestUrl: `${githubRelease}/${assetName}.manifest.json`,
      },
      {
        downloadUrl: `${supabaseS3}/${assetName}.tar.zst`,
        manifestUrl: `${supabaseS3}/${assetName}.manifest.json`,
      },
    ],
    requiredRuntimePaths: resolved.requiredRuntimePaths,
    executablePath: resolved.executablePath,
  };
};

/** Binds an explicit pin to its service kind's executable and runtime paths. */
export const resolveArtifact = Effect.fn("Artifacts.resolveArtifact")(function* (request: {
  readonly service: ArtifactKind;
  readonly pin: ArtifactPin;
}) {
  if (!Object.hasOwn(definitions, request.service))
    return yield* new ArtifactError({
      message: `Unknown service kind: ${request.service}`,
      kind: "configuration",
    });
  const selected = definitions[request.service];
  const { pin } = request;
  return {
    service: request.service,
    version: pin.upstreamVersion,
    releaseVersion: releaseVersion(pin),
    image: pin.image,
    natives: pin.natives,
    executablePath: selected.executablePath,
    requiredRuntimePaths: selected.requiredRuntimePaths,
  };
});

/** The compiled default pin of every stack service; the database runs the stock default line. */
export const defaultArtifactSelection = (): ArtifactSelection => ({
  database: definitions.database.defaultPin,
  rest: definitions.rest.defaultPin,
  auth: definitions.auth.defaultPin,
  realtime: definitions.realtime.defaultPin,
  storage: definitions.storage.defaultPin,
  imgproxy: definitions.imgproxy.defaultPin,
  functions: definitions.functions.defaultPin,
  studio: definitions.studio.defaultPin,
  pgmeta: definitions.pgmeta.defaultPin,
  mail: definitions.mail.defaultPin,
  analytics: definitions.analytics.defaultPin,
  pooler: definitions.pooler.defaultPin,
});

const ORIOLEDB_SUFFIX = "-orioledb";

/** PostgreSQL major of a database artifact version or major alias. */
export const postgresMajor = (version: string): string => version.split(".")[0] ?? version;

/** Whether a database artifact version is an OrioleDB build. */
export const isOrioledbVersion = (version: string): boolean => version.endsWith(ORIOLEDB_SUFFIX);

/**
 * Release line of a database artifact version: the PostgreSQL major of a stock build (`17`), or the
 * exact OrioleDB build (`17.11.0.002-orioledb`), since a newer OrioleDB build may refuse older data.
 * Initialized data is reusable only within one line.
 */
export const postgresLine = (version: string): string =>
  isOrioledbVersion(version) ? version : postgresMajor(version);

/** Database artifact version of a `db.orioledb_version` value. */
export const orioledbPostgresVersion = (orioledbVersion: string): string =>
  `${orioledbVersion}${ORIOLEDB_SUFFIX}`;

/** `db.orioledb_version` value of an OrioleDB database artifact version. */
export const orioledbConfigVersion = (version: string): string =>
  version.slice(0, -ORIOLEDB_SUFFIX.length);

/** `db.orioledb_version` values the catalog pins an OrioleDB artifact for. */
export const orioledbVersions = (): ReadonlyArray<string> =>
  Object.keys(definitions.database.pins).filter(isOrioledbVersion).map(orioledbConfigVersion);

/**
 * The compiled database pin for a PostgreSQL major alias (the pinned stock build of that major) or
 * an exact pinned upstream version such as an OrioleDB build.
 */
export const databaseArtifactPin = (version: string): Effect.Effect<ArtifactPin, ArtifactError> => {
  const pins = Object.values(definitions.database.pins);
  const pin =
    pins.find((candidate) => candidate.upstreamVersion === version) ??
    pins.find(
      (candidate) =>
        !isOrioledbVersion(candidate.upstreamVersion) &&
        postgresMajor(candidate.upstreamVersion) === version,
    );
  return pin === undefined
    ? Effect.fail(
        new ArtifactError({
          message: `Unsupported database artifact version: ${version}`,
          service: "database",
          version,
          kind: "configuration",
        }),
      )
    : Effect.succeed(pin);
};

/** The slim-services producer that publishes releases of an artifact. */
export const artifactSourceService = (service: ArtifactKind): string =>
  definitions[service].sourceService;

/** Service kinds the stack runs, in artifact catalog order; legacy-only artifacts are omitted. */
export const artifactServiceKinds = (): ReadonlyArray<ServiceKind> =>
  Record.keys(definitions).filter(isServiceKind);

/**
 * Every catalog pin in catalog order, including additional upstream lines. `isDefault` marks the
 * pin the default selection runs (postgres's 17.x line today); every
 * other pin (postgres's 15.x and OrioleDB lines) carries `isDefault: false`.
 */
export const catalogPins = (): ReadonlyArray<{
  readonly service: ArtifactKind;
  readonly sourceService: string;
  readonly pin: ArtifactPin;
  readonly isDefault: boolean;
}> =>
  Record.keys(definitions).flatMap((service) => {
    const { sourceService, defaultPin, pins } = definitions[service];
    return Object.values(pins).map((pin) => ({
      service,
      sourceService,
      pin,
      isDefault: pin.upstreamVersion === defaultPin.upstreamVersion,
    }));
  });

const artifactKey = (artifact: SlimServicesArtifact): string =>
  `slim-services/${artifact.service}/${artifact.version}/${artifact.target}`;

/** Builds the native store request shared by ahead-of-time preparation and launch-time use. */
const nativeStoreRequest = Effect.fn("Artifacts.nativeStoreRequest")(function* (
  request: { readonly service: ArtifactKind; readonly pin: ArtifactPin },
  platform: { readonly os: string; readonly arch: string },
) {
  const resolved = yield* resolveArtifact(request);
  const target = targetForPlatform(platform);
  if (target === undefined)
    return yield* new ArtifactError({
      message: `Native artifacts are unsupported on ${platformText(platform)}`,
      service: request.service,
      version: resolved.version,
      platform: platformText(platform),
      kind: "platform-unsupported",
    });
  const releasesUrl = yield* slimReleasesUrl;
  const sourceArtifact = artifactFor(request.service, resolved, target, releasesUrl);
  const key = artifactKey(sourceArtifact);
  const source = makeSlimServicesSource((candidate) =>
    candidate.key === key ? sourceArtifact : undefined,
  );
  return {
    resolved,
    storeRequest: {
      key,
      requiredRuntimePaths: resolved.requiredRuntimePaths,
      executablePath: resolved.executablePath,
    },
    source,
  };
});

const toNativeArtifact = (
  resolved: ArtifactResolution,
  prepared: {
    readonly path: string;
    readonly lockPath: string;
    readonly outcome: "cached" | "downloaded";
  },
  path: Path.Path,
): PreparedNativeArtifact => ({
  service: resolved.service,
  version: resolved.version,
  root: prepared.path,
  executable: path.join(prepared.path, resolved.executablePath),
  lockPath: prepared.lockPath,
  outcome: prepared.outcome,
});

/** Ahead-of-time: downloads and publishes the generation, but pins nothing. */
export const prepareNativeArtifact = Effect.fn("Artifacts.prepareNativeArtifact")(function* (
  request: { readonly service: ArtifactKind; readonly pin: ArtifactPin },
  cacheRoot: string,
  platform: { readonly os: string; readonly arch: string } = {
    os: process.platform,
    arch: process.arch,
  },
) {
  const resolved = yield* resolveArtifact(request);
  return yield* Effect.gen(function* () {
    const built = yield* nativeStoreRequest(request, platform);
    const store = yield* makeArtifactStore({ cacheRoot, source: built.source });
    const prepared = yield* store.prepare(built.storeRequest);
    const path = yield* Path.Path;
    return toNativeArtifact(built.resolved, prepared, path);
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof ArtifactError
        ? cause
        : new ArtifactError({
            message: `Unable to prepare ${request.service} artifact: ${errorMessage(cause)}`,
            service: request.service,
            version: resolved.version,
            cause,
          }),
    ),
  );
});

/**
 * The one scoped launch-time operation: pins the generation, resolves or prepares it, and returns
 * its paths. Every consumer must use the returned paths only inside this scope.
 */
export const useNativeArtifact = Effect.fn("Artifacts.useNativeArtifact")(function* (
  request: { readonly service: ServiceKind; readonly pin: ArtifactPin },
  cacheRoot: string,
  platform: { readonly os: string; readonly arch: string } = {
    os: process.platform,
    arch: process.arch,
  },
) {
  const resolved = yield* resolveArtifact(request);
  return yield* Effect.gen(function* () {
    const built = yield* nativeStoreRequest(request, platform);
    const store = yield* makeArtifactStore({ cacheRoot, source: built.source });
    const prepared = yield* store.use(built.storeRequest);
    const path = yield* Path.Path;
    return toNativeArtifact(built.resolved, prepared, path);
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof ArtifactError
        ? cause
        : new ArtifactError({
            message: `Unable to prepare ${request.service} artifact: ${errorMessage(cause)}`,
            service: request.service,
            version: resolved.version,
            cause,
          }),
    ),
  );
});
