/**
 * Structured result types for `localharness` built-in tools.
 *
 * Each result class normalizes snake_case and camelCase protobuf payload fields
 * from harness step responses and implements {@link Object.prototype.toString}
 * for human-readable rendering.
 *
 * Port of `google.antigravity.connections.local.types` (v0.1.24).
 */

import os from "node:os";

/**
 * Structured output returned by the built-in `run_command` tool.
 */
export class RunCommandResult {
  /** Combined standard output and standard error captured from the command. */
  output: string;

  /**
   * Creates a {@link RunCommandResult} from a harness tool payload.
   *
   * @param init - Raw payload accepting `output`, `combined_output`, or `combinedOutput`.
   */
  constructor(init: { output?: string; combined_output?: string; combinedOutput?: string } = {}) {
    this.output = init.output ?? init.combined_output ?? init.combinedOutput ?? "";
  }

  /**
   * Returns the captured command output string.
   *
   * @returns The combined command output.
   */
  toString(): string {
    return this.output;
  }
}

/**
 * Single filesystem entry returned within a {@link ListDirectoryResult}.
 */
export class ListDirectoryEntry {
  /** Entry filename or relative name within the listed directory. */
  name: string;
  /** Whether the entry is a directory rather than a regular file. */
  isDirectory: boolean;
  /** File size in bytes (typically `0` for directories). */
  fileSize: number;

  /**
   * Creates a {@link ListDirectoryEntry} from camelCase or snake_case wire fields.
   *
   * @param init - Raw directory entry payload.
   */
  constructor(init: {
    name?: string;
    isDirectory?: boolean;
    is_directory?: boolean;
    fileSize?: number;
    file_size?: number;
  } = {}) {
    this.name = init.name ?? "";
    this.isDirectory = init.isDirectory ?? init.is_directory ?? false;
    this.fileSize = init.fileSize ?? init.file_size ?? 0;
  }
}

/**
 * Structured output returned by the built-in `list_dir` (`list_directory`) tool.
 */
export class ListDirectoryResult {
  /** Normalized directory entries returned by the listing. */
  entries: ListDirectoryEntry[];

  /**
   * Creates a {@link ListDirectoryResult}, coercing raw entry records into
   * {@link ListDirectoryEntry} instances.
   *
   * @param init - Raw payload accepting either `entries` or `results`.
   */
  constructor(init: {
    entries?: Array<ListDirectoryEntry | Record<string, unknown>>;
    results?: Array<ListDirectoryEntry | Record<string, unknown>>;
  } = {}) {
    const raw = init.entries ?? init.results ?? [];
    this.entries = raw.map((e) =>
      e instanceof ListDirectoryEntry ? e : new ListDirectoryEntry(e as any),
    );
  }

  /**
   * Formats all directory entries as newline-separated human-readable lines.
   *
   * @returns Formatted directory listing with directory markers and file sizes.
   */
  toString(): string {
    return this.entries
      .map((e) => (e.isDirectory ? `${e.name}/ (dir)` : `${e.name} (${e.fileSize} bytes)`))
      .join(os.EOL);
  }
}

/**
 * Structured output returned by the built-in `search_dir` (`search_directory`) tool.
 */
export class SearchDirectoryResult {
  /** Total number of matching search results found. */
  numResults: number;

  /**
   * Creates a {@link SearchDirectoryResult} from a harness tool payload.
   *
   * @param init - Raw payload accepting `numResults` or `num_results`.
   */
  constructor(init: { numResults?: number; num_results?: number } = {}) {
    this.numResults = init.numResults ?? init.num_results ?? 0;
  }

  /**
   * Returns a concise summary of the match count.
   *
   * @returns Match count formatted as `"<numResults> results"`.
   */
  toString(): string {
    return `${this.numResults} results`;
  }
}

/**
 * Structured output returned by the built-in `find_file` tool.
 */
export class FindFileResult {
  /** Raw text output listing matched files. */
  output: string;

  /**
   * Creates a {@link FindFileResult} from a harness tool payload.
   *
   * @param init - Raw payload containing the file search `output`.
   */
  constructor(init: { output?: string } = {}) {
    this.output = init.output ?? "";
  }

  /**
   * Returns the file search output string.
   *
   * @returns Matched file listing text.
   */
  toString(): string {
    return this.output;
  }
}

/**
 * Structured output returned by the built-in `edit_file` tool.
 */
export class EditFileResult {
  /** Human-readable summary or diff description of the applied file edit. */
  summary: string;

  /**
   * Creates an {@link EditFileResult} from a harness tool payload.
   *
   * @param init - Raw payload containing the edit `summary`.
   */
  constructor(init: { summary?: string } = {}) {
    this.summary = init.summary ?? "";
  }

  /**
   * Returns the edit summary string.
   *
   * @returns Summary of applied changes.
   */
  toString(): string {
    return this.summary;
  }
}

/**
 * Structured output returned by the built-in `generate_image` tool.
 */
export class GenerateImageResult {
  /** Logical name or identifier of the generated image. */
  imageName: string;
  /** Aspect ratio specification used when generating the image (e.g., `"16:9"`). */
  aspectRatio: string;
  /** Filesystem path where the generated image was written. */
  outputPath: string;

  /**
   * Creates a {@link GenerateImageResult} from camelCase or snake_case wire fields.
   *
   * @param init - Raw image generation result payload.
   */
  constructor(init: {
    imageName?: string;
    image_name?: string;
    aspectRatio?: string;
    aspect_ratio?: string;
    outputPath?: string;
    output_path?: string;
  } = {}) {
    this.imageName = init.imageName ?? init.image_name ?? "";
    this.aspectRatio = init.aspectRatio ?? init.aspect_ratio ?? "";
    this.outputPath = init.outputPath ?? init.output_path ?? "";
  }

  /**
   * Returns the output file path, falling back to the image name when empty.
   *
   * @returns Preferred string representation of the generated image.
   */
  toString(): string {
    return this.outputPath || this.imageName;
  }
}

/**
 * Structured output returned by the built-in `search_web` tool.
 */
export class SearchWebResult {
  /** Synthesized summary of the web search results. */
  summary: string;

  /**
   * Creates a {@link SearchWebResult} from a harness tool payload.
   *
   * @param init - Raw payload containing the search `summary`.
   */
  constructor(init: { summary?: string } = {}) {
    this.summary = init.summary ?? "";
  }

  /**
   * Returns the web search summary string.
   *
   * @returns Web search summary text.
   */
  toString(): string {
    return this.summary;
  }
}

/**
 * Structured output returned by the built-in `read_url_content` tool.
 */
export class ReadUrlContentResult {
  /** Title of the fetched web page or document, if available. */
  title: string;
  /** Summary or extracted text snippet of the fetched URL content. */
  summary: string;
  /** Local filesystem path where the full fetched content was saved, if any. */
  contentPath: string;

  /**
   * Creates a {@link ReadUrlContentResult} from camelCase or snake_case wire fields.
   *
   * @param init - Raw URL content result payload.
   */
  constructor(init: {
    title?: string;
    summary?: string;
    contentPath?: string;
    content_path?: string;
  } = {}) {
    this.title = init.title ?? "";
    this.summary = init.summary ?? "";
    this.contentPath = init.contentPath ?? init.content_path ?? "";
  }

  /**
   * Returns the most descriptive non-empty field (`summary`, then `title`, then `contentPath`).
   *
   * @returns Human-readable representation of the URL content result.
   */
  toString(): string {
    return this.summary || this.title || this.contentPath;
  }
}

/**
 * Generic plain-text output returned by built-in tools without a specialized schema.
 */
export class TextResult {
  /** Plain-text payload returned by the tool. */
  text: string;

  /**
   * Creates a {@link TextResult} from a harness tool payload.
   *
   * @param init - Raw payload containing `text`.
   */
  constructor(init: { text?: string } = {}) {
    this.text = init.text ?? "";
  }

  /**
   * Returns the underlying text payload.
   *
   * @returns Tool output text.
   */
  toString(): string {
    return this.text;
  }
}

/**
 * Union of all structured built-in tool output types emitted by `localharness`.
 */
export type ToolOutput =
  | RunCommandResult
  | ListDirectoryResult
  | SearchDirectoryResult
  | FindFileResult
  | EditFileResult
  | GenerateImageResult
  | SearchWebResult
  | ReadUrlContentResult
  | TextResult;
