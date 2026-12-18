import { expect } from 'chai';
import { CommandType, ErrorCode, TFCardStatus } from 'eufy-security-client';

import { commandResultError } from './commandResult';

const error = (command_type: CommandType, return_code: number): string | undefined =>
    commandResultError({ command_type, return_code });

describe('commandResult => commandResultError', () => {
    it('should report no error for a successful command', () => {
        for (const type of [
            CommandType.CMD_SET_ARMING,
            CommandType.CMD_DOWNLOAD_VIDEO,
            CommandType.CMD_STORAGE_INFO_HB3,
            CommandType.CMD_SDINFO_EX,
        ]) {
            expect(error(type, 0), CommandType[type]).to.equal(undefined);
        }
    });

    it('should name the error of a failed command', () => {
        expect(error(CommandType.CMD_SET_ARMING, ErrorCode.ERROR_COMMAND_TIMEOUT)).to.equal(
            `ERROR_COMMAND_TIMEOUT (${ErrorCode.ERROR_COMMAND_TIMEOUT})`,
        );
    });

    it('should leave a failed recording download to the downloader', () => {
        expect(error(CommandType.CMD_DOWNLOAD_VIDEO, ErrorCode.ERROR_FAILED_TO_REQUEST)).to.equal(undefined);
        expect(error(CommandType.CMD_DOWNLOAD_CANCEL, ErrorCode.ERROR_FAILED_TO_REQUEST)).to.equal(undefined);
    });

    it('should not report the lock status query', () => {
        expect(error(CommandType.P2P_QUERY_STATUS_IN_LOCK, ErrorCode.ERROR_PPCS_NOT_INITIALIZED)).to.equal(undefined);
    });

    it('should report a failed HomeBase 3 storage query unless the station is busy', () => {
        expect(error(CommandType.CMD_STORAGE_INFO_HB3, ErrorCode.ERROR_DEV_BUSY)).to.equal(undefined);
        expect(error(CommandType.CMD_STORAGE_INFO_HB3, ErrorCode.ERROR_PPCS_NOT_INITIALIZED)).to.equal(
            `ERROR_PPCS_NOT_INITIALIZED (${ErrorCode.ERROR_PPCS_NOT_INITIALIZED})`,
        );
    });

    it('should name an SD card failure by its card status, but not a removed or busy card', () => {
        expect(error(CommandType.CMD_SDINFO_EX, TFCardStatus.REMOVE)).to.equal(undefined);
        expect(error(CommandType.CMD_SDINFO_EX, TFCardStatus.BUSY)).to.equal(undefined);
        expect(error(CommandType.CMD_SDINFO_EX, TFCardStatus.MOUNT_FAIL)).to.equal(
            `MOUNT_FAIL (${TFCardStatus.MOUNT_FAIL})`,
        );
    });

    it('should still report an unknown return code or command type', () => {
        expect(error(CommandType.CMD_SET_ARMING, 123456)).to.match(/\(123456\)$/);
        expect(error(-42 as CommandType, -1)).to.equal(`ERROR_PPCS_NOT_INITIALIZED (-1)`);
    });
});
