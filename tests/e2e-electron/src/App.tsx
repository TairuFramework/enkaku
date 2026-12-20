import { createRendererClient } from '@enkaku/electron/renderer'
import { type Token, verifyToken } from '@kokuin/token'
import { useEffect, useState } from 'react'
import { Button, StyleSheet, Text, View } from 'react-native'

import type { Protocol } from './protocol'

const client = createRendererClient<Protocol>()

type Data = {
  test: string
}

export default function App() {
  const [backend, setBackend] = useState<string | null>(null)
  const [signedToken, setSignedToken] = useState<string | null>(null)
  const [verifiedToken, setVerifiedToken] = useState<Token<Data> | null>(null)

  useEffect(() => {
    client.request('backend').then(setBackend)
  }, [])

  let button = null
  if (signedToken == null) {
    button = (
      <Button
        title="Sign token"
        onPress={() => {
          client.request('sign', { param: { payload: { test: 'OK' } } }).then(setSignedToken)
        }}
      />
    )
  } else if (verifiedToken == null) {
    button = (
      <Button
        title="Verify token"
        onPress={() => {
          verifyToken<Data>({ token: signedToken, keyPurpose: 'write' }).then(setVerifiedToken)
        }}
      />
    )
  }
  return (
    <View style={styles.container}>
      {backend ? <Text>Crypto backend: {backend}</Text> : null}
      {button}
      {verifiedToken ? <Text>Verified token: {verifiedToken.payload.test}</Text> : null}
    </View>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 10,
  },
})
