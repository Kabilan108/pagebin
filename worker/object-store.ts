import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";

const WRITE_RETRIES = 3;

const WRITE_BACKOFF = Schedule.exponential("25 millis").pipe(Schedule.jittered);

export interface StoredText {
  readonly text: string;
  readonly etag: string;
}

export interface ObjectMutation<Result> {
  readonly result: Result;
  /** The object's next contents, or null to leave it untouched. */
  readonly write: string | null;
}

export class StorageError extends Data.TaggedError("StorageError")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

export class WriteConflict extends Data.TaggedError("WriteConflict")<{
  readonly key: string;
}> {}

export class ObjectStore extends Context.Service<
  ObjectStore,
  {
    readonly get: (key: string) => Effect.Effect<StoredText | null, StorageError>;
    /** Writes only if the object still has this ETag, or still does not exist when it is null. */
    readonly putIfUnchanged: (
      key: string,
      text: string,
      etag: string | null,
      contentType: string,
    ) => Effect.Effect<void, StorageError | WriteConflict>;
  }
>()("pagebin/ObjectStore") {}

export function r2ObjectStore(bucket: R2Bucket): ObjectStore["Service"] {
  return {
    get: Effect.fn("ObjectStore.get")((key: string) =>
      Effect.tryPromise({
        try: async () => {
          const object = await bucket.get(key);

          return object ? { text: await object.text(), etag: object.etag } : null;
        },
        catch: (cause) => new StorageError({ message: `Failed to read ${key} from R2.`, cause }),
      }),
    ),
    putIfUnchanged: Effect.fn("ObjectStore.putIfUnchanged")(function* (
      key: string,
      text: string,
      etag: string | null,
      contentType: string,
    ) {
      const written = yield* Effect.tryPromise({
        try: () =>
          bucket.put(key, text, {
            httpMetadata: { contentType },
            onlyIf: etag === null ? { etagDoesNotMatch: "*" } : { etagMatches: etag },
          }),
        catch: (cause) => new StorageError({ message: `Failed to write ${key} to R2.`, cause }),
      });

      if (written === null) return yield* new WriteConflict({ key });
    }),
  };
}

/**
 * Reads an object, applies `mutate` and writes the result back if nobody else wrote in between.
 * Only a lost race retries, with a fresh read. A failed put may still have committed, so it is
 * reported instead of being applied twice.
 */
export const mutateObject = Effect.fn("mutateObject")(function* <Result, E, R>(
  key: string,
  contentType: string,
  mutate: (current: StoredText | null) => Effect.Effect<ObjectMutation<Result>, E, R>,
) {
  const store = yield* ObjectStore;

  const attempt = Effect.gen(function* () {
    const current = yield* store.get(key);
    const { result, write } = yield* mutate(current);

    if (write !== null) {
      yield* store.putIfUnchanged(key, write, current?.etag ?? null, contentType);
    }

    return result;
  });

  return yield* attempt.pipe(
    Effect.retry({
      schedule: WRITE_BACKOFF,
      times: WRITE_RETRIES,
      while: Predicate.isTagged("WriteConflict"),
    }),
  );
});
