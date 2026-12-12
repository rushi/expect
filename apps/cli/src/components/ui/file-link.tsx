import * as path from "node:path";
import * as url from "node:url";
import { Text, Transform } from "ink";
import terminalLink from "terminal-link";

interface FileLinkProps {
  path: string;
  label?: string;
}

const isFileUrl = (value: string): boolean => value.startsWith("file://");

export const FileLink = ({ path: filePath, label }: FileLinkProps) => {
  const absolutePath = isFileUrl(filePath) ? url.fileURLToPath(filePath) : path.resolve(filePath);
  const fileUrl = isFileUrl(filePath) ? filePath : url.pathToFileURL(absolutePath).href;

  const renderLink = (text: string) => terminalLink(text, fileUrl, { fallback: true });

  return (
    <Transform transform={renderLink}>
      <Text>
        <Text>{label ?? absolutePath}</Text>
      </Text>
    </Transform>
  );
};
