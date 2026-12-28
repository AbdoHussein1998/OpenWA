import { ConflictException } from '@nestjs/common';
import { observeLifecycle } from './log-lifecycle';
it('preserves the promise and logs only recognized reasons',async()=>{
 const event=jest.fn();
 const err=new ConflictException({code:'RUNTIME_ATTEMPT_UNVERIFIED',message:'private'});
 const pending=Promise.reject(err);
 expect(observeLifecycle({event},'cmd','start',()=>pending)).toBe(pending);
 await expect(pending).rejects.toBe(err);
 expect(event.mock.calls[0][4].reasonCode).toBe('RUNTIME_ATTEMPT_UNVERIFIED');
 expect(()=>observeLifecycle({event},'cmd','start',()=>{throw new ConflictException({code:'private'})})).toThrow();
 expect(event.mock.calls[1][4].reasonCode).toBe('COMMAND_REJECTED');
 expect(JSON.stringify(event.mock.calls)).not.toContain('private');
});
