import { openSync, closeSync, fsyncSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
/** 原子写:写临时文件并 fsync,再 rename 覆盖;中途崩溃时原文件仍是上一份完整内容。 */
export function durableText(file: string, value: string) {
    const tmp = `${file}.${randomUUID()}.tmp`;
    const fd = openSync(tmp, "wx", 0o600);
    try {
        writeFileSync(fd, value);
        fsyncSync(fd);
    }
    catch (error) {
        try {
            unlinkSync(tmp);
        }
        catch { }
        throw error;
    }
    finally {
        closeSync(fd);
    }
    renameSync(tmp, file);
    const parent = openSync(path.dirname(file), "r");
    try {
        fsyncSync(parent);
    }
    finally {
        closeSync(parent);
    }
}
export function durableJson(file: string, value: unknown) {
    durableText(file, JSON.stringify(value));
}
