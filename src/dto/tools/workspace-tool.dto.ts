import { Integer, List, Text } from "@agboss/core/dto";

export class FilePathDto {
  @Text({ prompt: "a file path relative to the target directory", minLength: 1 })
  path!: string;
}

export class FileContentDto {
  @Text({ prompt: "the file's text" })
  content!: string;
}

export class SearchQueryDto {
  @Text({ prompt: "the text to look for", minLength: 1 })
  query!: string;

  @Text({
    prompt: "only files matching this glob, relative to the target directory",
    optional: true,
  })
  glob?: string;
}

export class SearchHitDto {
  @Text({ prompt: "the file" })
  path!: string;

  @Integer({ prompt: "the line, from 1", min: 1 })
  line!: number;

  @Text({ prompt: "the line's text" })
  text!: string;
}

export class SearchResultsDto {
  @List(SearchHitDto, { prompt: "the matching lines, at most 50" })
  hits!: SearchHitDto[];
}

export class WriteFileDto {
  @Text({ prompt: "a file path relative to the target directory", minLength: 1 })
  path!: string;

  @Text({ prompt: "the whole new text of the file" })
  content!: string;
}

export class EditFileDto {
  @Text({ prompt: "a file path relative to the target directory", minLength: 1 })
  path!: string;

  @Text({ prompt: "text that occurs exactly once in the file", minLength: 1 })
  oldText!: string;

  @Text({ prompt: "what replaces it" })
  newText!: string;
}

export class WriteDoneDto {
  @Text({ prompt: "the file written, relative to the target directory" })
  path!: string;
}
