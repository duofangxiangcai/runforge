import { Test } from '@nestjs/testing'
import * as destination from './log-destination'
import * as config from './logging.config'
import { LoggingModule } from './logging.module'

describe('LoggingModule', () => {
  afterEach(() => jest.restoreAllMocks())

  it('reads the shared config when Nest builds it and closes the destination on shutdown', async () => {
    const read = jest.spyOn(config, 'loggingConfig')
    const close = jest.fn(async () => {})
    jest
      .spyOn(destination, 'buildLogDestination')
      .mockReturnValue({ stream: { write: () => true }, close })

    const dynamic = LoggingModule.forRoot()
    expect(read).not.toHaveBeenCalled()

    const app = await Test.createTestingModule({ imports: [dynamic] }).compile()
    expect(read).toHaveBeenCalled()
    await app.close()
    expect(close).toHaveBeenCalledTimes(1)
  })
})
