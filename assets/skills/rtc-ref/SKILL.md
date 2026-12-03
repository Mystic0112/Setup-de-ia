---
name: rtc-ref
description: Referência dos dois repositórios oficiais da Receita Federal para a Reforma Tributária do Consumo — Calculadora de Tributos do regime regular (Java, CBS, IBS e Imposto Seletivo, dados abertos, XML) e Gerador de DANFSe (Go, PDF da NFS-e). Carregue quando precisar rodar ou consultar a calculadora, conferir cálculo ou arredondamento, entender código de erro ou rejeição, validar ou gerar XML, ou gerar o DANFSe de uma NFS-e de teste.
user-invocable: false
---

# Calculadora RTC e Gerador de DANFSe (Receita Federal)

Carregada sob demanda pela `contador`. Fontes (MIT): `github.com/ReceitaFederal/calculadora-rtc-regime-regular` e `github.com/ReceitaFederal/calculadora-rtc-gerador-danfse`. Escrita em 2026-12-03 a partir dos READMEs, ADRs e ROADMAPs; a Release 15 saiu em outubro de 2026 e a 16 está planejada. **Não executei nenhum dos dois serviços ao escrever isto.** Confirme versão e comandos no `README.md` e no `CHANGELOG.md` do commit que for usar.

## Regras de uso

- **Local e com dado de teste.** Suba os serviços em `localhost`. Não mande XML, CNPJ ou CPF reais para simulador ou serviço de terceiros.
- **Conflito de porta**: os dois sobem em `8080` por padrão. Rode o DANFSe com `SERVER_PORT=8081`.
- **O que está no banco vale**: as tabelas oficiais (CST, `cClassTrib`, alíquotas, fundamentações) são dados da calculadora. Não complete lacuna com alíquota de memória.
- **Regra ainda não implementada** é um resultado possível (`tratamento ainda não implementado`). Diga isso em vez de estimar.

## Calculadora de Tributos — regime regular

API REST em Java 25, Spring Boot 4, banco SQLite embarcado (somente leitura, gerado por Flyway), Springdoc. Calcula CBS, IBS e Imposto Seletivo nas operações do regime geral (LC 214/2025).

Subir (da raiz do clone, perfil offline):

```bash
mkdir -p ./calculadora/db
./mvnw flyway:migrate -Dflyway.configFiles=./flyway/flyway-pro.conf --batch-mode --errors
./mvnw spring-boot:run -Dspring-boot.run.profiles=offline
```

Sem o banco gerado, o perfil offline não inicia. Base: `http://localhost:8080/api/calculadora`; Swagger em `http://localhost:8080/api/swagger-ui.html`. Exemplos de chamada em `docs/exemplos.md`.

| Para | Endpoint |
|---|---|
| Calcular a operação (falha no primeiro erro) | `POST /regime-geral` |
| Calcular com erro por item, sem interromper os demais | `POST /observabilidade/regime-geral` |
| Descrição de código de erro (ex.: `REG-011`) | `GET /observabilidade/erros?codigo=REG-011` |
| Base de cálculo unificada NF-e/NFC-e e NFS-e | `POST /base-calculo/base-calculo-unificada` e `.../base-calculo-unificada-nfse` |
| Gerar XML do grupo a partir do resultado | `POST /xml/generate?tipo=nfe` |
| Validar XML (grupo ou nota) contra o XSD | `POST /xml/validate?tipo=nfe&subtipo=grupo` |
| CST e `cClassTrib` | `GET /dados-abertos/situacoes-tributarias/cbs-ibs` e `.../classificacoes-tributarias/...` |
| Fundamentação legal, NCM, NBS | `GET /dados-abertos/fundamentacoes-legais`, `/ncm`, `/nbs` |
| Alíquotas de referência | `GET /dados-abertos/aliquota-uniao`, `/aliquota-uf`, `/aliquota-municipio` |

### Decisões que mudam como você lê o resultado (ADRs do repo)

- **Regra no dado, não no código** (ADR001): as fórmulas de alíquota, base e tributo ficam em expressões no banco (`TratamentoTributario`), avaliadas com JEXL em sandbox. Mudar a regra é mudar o dado; cada resultado é rastreável ao tratamento usado.
- **Banco somente leitura** (ADR004) e migrações versionadas pelo Flyway (ADR009). Atualizar tabela oficial significa gerar o banco de novo.
- **Precisão numérica** (ADR003, datado de 17/11/2026, releia o atual): o resultado precisa fechar consigo mesmo, porque a autorização confere cada número contra os outros do documento. Em resumo: modo `HALF_EVEN` único; conta interna exata; **cada número publicado é arredondado uma vez** (valor monetário com 2 casas, alíquota com até 4) e **o número publicado é o que entra na conta seguinte**; somas usam os valores publicados (`vIBS = vIBSUF + vIBSMun`, total = soma dos itens). Um total que não fecha com a soma dos itens é rejeição de autorização (o ADR cita a 1091).
- **Erros** (ADR007): `ProblemDetail` (RFC 7807); validação de entrada `422`, não encontrado `404`, JSON malformado `400`, erro interno `500`.
- **Observabilidade** (ADR010 e ROADMAP): o endpoint de observabilidade classifica o resultado por item (cálculo realizado, inconsistência de entrada, falha técnica, tratamento não implementado).

## Gerador de DANFSe

Serviço HTTP em Go 1.27 (Echo; PDF gerado direto com a biblioteca Folio, sem HTML nem navegador) que transforma o XML de uma NFS-e em PDF. Há também um build WebAssembly com o mesmo núcleo.

```bash
SERVER_PORT=8081 go run ./cmd/danfse        # ou: task run
curl -X POST "http://localhost:8081/api/danfse?canhoto=false" \
  -H "Content-Type: application/xml" --data-binary @nfse-teste.xml -o danfse.pdf
```

- Parâmetros: `stc` (situação da nota: `0` válida, `1` substituída, `2` cancelada) e `canhoto` (`true` por padrão).
- Entrada: XML de até 5 MiB (`XML_MAX_SIZE_BYTES`, teto de 32 MiB). DTD e entidades são recusados; um `&` não escapado, comum em XML antigo, é corrigido de forma controlada.
- Erros: XML inválido retorna `400`. **Hoje erros internos também saem como `400`**; a separação fina entre `400` e `5xx` está na fila de melhorias do repo.
- Saúde: `GET /health/live` e `GET /health/ready`. Swagger em `/api/swagger-ui/index.html`.
- Logs em JSON no stderr, um por requisição, com `request_id` gerado pelo servidor. **Nunca** logam corpo do XML, PDF, querystring ou IDs fiscais.
- O layout segue a NT 008 SE/CGNFS-e (`docs/nt-008-se-cgnfse-danfse-20260714-v1-02.pdf` no repo). Consulte esse PDF para qualquer dúvida de campo ou posição.
- O DANFSe é a representação gráfica. **Não substitui a emissão e a autorização da NFS-e.**

## Fluxos de trabalho

1. **Calcular e conferir uma operação**: monte o JSON de entrada pelo Swagger, rode `POST /regime-geral` (ou o de observabilidade para um lote), compare cada total com o documento e liste as diferenças com a regra aplicada.
2. **Entender uma rejeição**: identifique o campo e a conferência que falhou (soma de itens, `vIBS`, valor contra base e alíquota). Reproduza com a calculadora e explique em que passo o número deixou de fechar.
3. **Enquadrar um item**: consulte CST e `cClassTrib` nos dados abertos, depois NCM ou NBS, depois a fundamentação legal. Leia o texto da norma com `leis-br` antes de citar artigo.
4. **Montar cenários de teste**: operações típicas e de borda (redução, diferimento, crédito presumido, pedágio, compra governamental, split payment, NFS-e por local da operação), cada uma com a entrada, o resultado esperado da calculadora e a regra. Entregue ao `qa` para virar teste.
5. **Gerar o DANFSe de teste**: XML de teste, `stc` e `canhoto` explícitos, e confira o PDF contra a NT.
6. **Acompanhar mudança**: leia `CHANGELOG.md` e `ROADMAP.md` dos dois repos e anote a release usada em toda resposta.

## O que dizer ao usuário no fim

Operação e dados usados, release ou commit da calculadora, resultado com a conta, diferenças contra o documento, o que não foi verificado, e quem deve validar (contador responsável ou advogado tributarista).
