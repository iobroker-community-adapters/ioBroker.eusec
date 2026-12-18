import { CommandType, ErrorCode, TFCardStatus, type CommandResult } from 'eufy-security-client';

/**
 * Decides whether the result of a station command is a failure worth an error in the log.
 *
 * @param result The result the station sent for a command
 * @returns The error as "<name> (<code>)", or undefined when the result is no failure, an expected
 *     one, or one another part of the adapter logs itself
 */
export const commandResultError = (result: Pick<CommandResult, 'command_type' | 'return_code'>): string | undefined => {
    const { command_type: type, return_code: code } = result;
    if (code === 0) {
        return undefined;
    }
    switch (type) {
        case CommandType.P2P_QUERY_STATUS_IN_LOCK:
        case CommandType.CMD_DOWNLOAD_VIDEO:
        case CommandType.CMD_DOWNLOAD_CANCEL:
            // The recording downloader logs the download results itself, at the level it chose.
            return undefined;
        case CommandType.CMD_STORAGE_INFO_HB3:
            return code === ErrorCode.ERROR_DEV_BUSY ? undefined : `${ErrorCode[code]} (${code})`;
        case CommandType.CMD_SDINFO_EX:
            return code === TFCardStatus.REMOVE || code === TFCardStatus.BUSY
                ? undefined
                : `${TFCardStatus[code]} (${code})`;
        default:
            return `${ErrorCode[code]} (${code})`;
    }
};
