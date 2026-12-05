# Enkaku client

## Installation

```sh
npm install @enkaku/client
```

## Request adapters

Use `RequestClient<Protocol>` for adapters that return ordinary promises.
`Client<Protocol>` satisfies this contract while its requests also expose cancellation and request metadata.
