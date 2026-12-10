import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';

import 'package:basic_utils/basic_utils.dart';
import 'package:crypto/crypto.dart';
import 'package:pointycastle/asn1.dart';

Uint8List peerPemBytes(String pem) => base64Decode(
  pem
      .split('\n')
      .where((line) => !line.startsWith('-----'))
      .join()
      .replaceAll(RegExp(r'\s'), ''),
);

String newDesktopPeerKey() => CryptoUtils.encodeEcPrivateKeyToPem(
  CryptoUtils.generateEcKeyPair().privateKey as ECPrivateKey,
);

Map<String, dynamic> desktopPeerProof(String device, String pem) {
  final key = CryptoUtils.ecPrivateKeyFromPem(pem);
  final public = ECPublicKey(key.parameters!.G * key.d!, key.parameters);
  final spki = base64Encode(
    peerPemBytes(CryptoUtils.encodeEcPublicKeyToPem(public)),
  );
  final issuedAt = DateTime.now().millisecondsSinceEpoch ~/ 1000;
  final data = utf8.encode(
    'soduwork-peer-key/v1\n$device\nmobile\n$issuedAt\n$spki',
  );
  final sig = CryptoUtils.ecSign(key, data, algorithmName: 'SHA-256/ECDSA');
  final der = ASN1Sequence(elements: [ASN1Integer(sig.r), ASN1Integer(sig.s)]);
  return {
    'role': 'mobile',
    'publicKey': spki,
    'issuedAt': issuedAt,
    'proof': base64Encode(der.encode()),
  };
}

/// The Hub issues X.509 v3 certificates with three single-valued UTF8 RDNs.
String checkPeerCertificate(
  Uint8List der,
  String device,
  String account,
  String role,
) {
  final certificate = ASN1Parser(der).nextObject() as ASN1Sequence;
  final tbs = (certificate.elements!.first as ASN1Sequence).elements!;
  final subject = <String, String>{};
  for (final item in (tbs[5] as ASN1Sequence).elements!) {
    final attr = ((item as ASN1Set).elements!.single as ASN1Sequence).elements!;
    final oid = (attr.first as ASN1ObjectIdentifier).objectIdentifierAsString!;
    if (subject.containsKey(oid)) throw const FormatException('直连证书身份重复');
    subject[oid] = (attr.last as ASN1UTF8String).utf8StringValue!;
  }
  if (subject['2.5.4.3'] != device ||
      subject['2.5.4.11'] != account ||
      subject['2.5.4.10'] != 'soduwork-peer-$role') {
    throw const FormatException('直连证书与所选账号或设备不匹配');
  }
  return sha256.convert(tbs[6].encodedBytes!).toString();
}

(Uint8List, String) desktopPeerPkcs12(String privateKey, String certificate) {
  final random = Random.secure();
  final password = base64UrlEncode(
    List.generate(32, (_) => random.nextInt(256)),
  );
  final bytes = Pkcs12Utils.generatePkcs12(
    privateKey,
    [certificate],
    password: password,
    certPbe: 'PBE-SHA1-3DES',
  );
  return (bytes, password);
}
